// SPDX-License-Identifier: GPL-2.0
/*
 * Fitipower FP5510 voice coil motor driver for DBR-W10 rear camera.
 * Drives the lens to the configured hyperfocal default position on power-on
 * so libcamera/Snapshot previews stay sharp without AF support.
 */
#include <linux/delay.h>
#include <linux/i2c.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/pm_runtime.h>
#include <linux/regulator/consumer.h>
#include <linux/workqueue.h>
#include <media/v4l2-ctrls.h>
#include <media/v4l2-subdev.h>

#define FP5510_NAME		"fp5510"
#define FP5510_MAX_FOCUS_POS	1023
#define FP5510_STEP_MODE	0x0d

static unsigned int default_focus = 260;
module_param(default_focus, uint, 0644);
MODULE_PARM_DESC(default_focus, "Default hyperfocal DAC position applied on VCM power-on (0..1023)");

struct fp5510 {
	struct v4l2_subdev sd;
	struct v4l2_ctrl_handler handler;
	struct v4l2_ctrl *focus;
	struct regulator *vcc;
	struct device *dev;
	struct mutex lock;
	struct delayed_work resume_work;
	bool powered;
	bool initialized;
	bool sys_suspended_powered;
};

static inline struct fp5510 *to_fp5510(struct v4l2_subdev *sd)
{
	return container_of(sd, struct fp5510, sd);
}

static int fp5510_write(struct fp5510 *p, u8 msb, u8 lsb)
{
	struct i2c_client *client = v4l2_get_subdevdata(&p->sd);
	u8 buf[2] = { msb, lsb };
	int ret;

	ret = i2c_master_send(client, buf, sizeof(buf));
	if (ret < 0)
		return ret;
	if (ret != sizeof(buf))
		return -EIO;
	return 0;
}

static int fp5510_init(struct fp5510 *p)
{
	int ret;

	if (p->initialized)
		return 0;

	ret = fp5510_write(p, 0xec, 0xa3);
	if (ret)
		return ret;
	fsleep(1000);
	ret = fp5510_write(p, 0xa1, 0x1c);
	if (ret)
		return ret;
	fsleep(1000);
	ret = fp5510_write(p, 0xa1, 0x00);
	if (ret)
		return ret;
	fsleep(1000);
	ret = fp5510_write(p, 0xdc, 0x51);
	if (ret)
		return ret;
	fsleep(1000);

	p->initialized = true;
	return 0;
}

static int fp5510_set_pos(struct fp5510 *p, u32 pos)
{
	u8 msb = (pos & 0x3f0) >> 4;
	u8 lsb = ((pos & 0x0f) << 4) | FP5510_STEP_MODE;
	int ret;

	ret = fp5510_init(p);
	if (ret)
		return ret;
	return fp5510_write(p, msb, lsb);
}

static int fp5510_power_on(struct fp5510 *p)
{
	u32 pos;
	int ret;

	if (p->powered)
		return 0;

	ret = regulator_enable(p->vcc);
	if (ret)
		return ret;
	fsleep(2000);
	p->powered = true;
	p->initialized = false;

	pos = p->focus ? (u32)p->focus->val : min(default_focus, (unsigned int)FP5510_MAX_FOCUS_POS);
	ret = fp5510_set_pos(p, pos);
	if (ret)
		dev_warn(p->dev, "fp5510 power-on focus set(%u) failed: %d\n", pos, ret);
	return 0;
}

static int fp5510_power_off(struct fp5510 *p)
{
	if (!p->powered)
		return 0;
	p->powered = false;
	p->initialized = false;
	return regulator_disable(p->vcc);
}

static int fp5510_suspend(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct fp5510 *p = to_fp5510(sd);
	int ret;

	cancel_delayed_work_sync(&p->resume_work);
	mutex_lock(&p->lock);
	p->sys_suspended_powered = false;
	ret = fp5510_power_off(p);
	mutex_unlock(&p->lock);
	return ret;
}

static int fp5510_resume(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct fp5510 *p = to_fp5510(sd);
	int ret;

	mutex_lock(&p->lock);
	ret = fp5510_power_on(p);
	mutex_unlock(&p->lock);
	return ret;
}

static void fp5510_resume_work_fn(struct work_struct *work)
{
	struct fp5510 *p = container_of(to_delayed_work(work), struct fp5510,
					resume_work);

	mutex_lock(&p->lock);
	if (p->sys_suspended_powered && !pm_runtime_suspended(p->dev) && !p->powered)
		fp5510_power_on(p);
	p->sys_suspended_powered = false;
	mutex_unlock(&p->lock);
}

static int fp5510_sys_suspend(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct fp5510 *p = to_fp5510(sd);
	int ret = 0;

	cancel_delayed_work_sync(&p->resume_work);
	mutex_lock(&p->lock);
	p->sys_suspended_powered = p->powered;
	if (p->powered)
		ret = fp5510_power_off(p);
	mutex_unlock(&p->lock);
	return ret;
}

static int fp5510_sys_resume(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct fp5510 *p = to_fp5510(sd);

	/*
	 * Leave VCM unpowered across s2idle resume even if userspace (e.g.
	 * PipeWire/libcamera) holds the subdev fd open while not streaming:
	 * sensor IOVDD (I2C pull-up) is off when idle, so writing CCI I2C here
	 * causes a 250ms timeout. fp5510_open() and fp5510_set_ctrl() lazily
	 * power VCM back on when the rear camera is actually used.
	 */
	mutex_lock(&p->lock);
	p->sys_suspended_powered = false;
	mutex_unlock(&p->lock);
	return 0;
}

static int fp5510_set_ctrl(struct v4l2_ctrl *ctrl)
{
	struct fp5510 *p = container_of(ctrl->handler, struct fp5510, handler);
	int ret;

	if (ctrl->id != V4L2_CID_FOCUS_ABSOLUTE)
		return -EINVAL;

	if (!pm_runtime_get_if_in_use(p->dev))
		return 0;

	mutex_lock(&p->lock);
	if (!p->powered)
		fp5510_power_on(p);
	ret = fp5510_set_pos(p, ctrl->val);
	mutex_unlock(&p->lock);
	pm_runtime_put(p->dev);
	return ret;
}

static const struct v4l2_ctrl_ops fp5510_ctrl_ops = {
	.s_ctrl = fp5510_set_ctrl,
};

static int fp5510_open(struct v4l2_subdev *sd, struct v4l2_subdev_fh *fh)
{
	struct fp5510 *p = to_fp5510(sd);
	int ret;

	ret = pm_runtime_resume_and_get(p->dev);
	if (ret < 0)
		return ret;

	mutex_lock(&p->lock);
	if (!p->powered)
		fp5510_power_on(p);
	mutex_unlock(&p->lock);
	return 0;
}

static int fp5510_close(struct v4l2_subdev *sd, struct v4l2_subdev_fh *fh)
{
	struct fp5510 *p = to_fp5510(sd);

	pm_runtime_put(p->dev);
	return 0;
}

static const struct v4l2_subdev_internal_ops fp5510_internal_ops = {
	.open = fp5510_open,
	.close = fp5510_close,
};

static const struct v4l2_subdev_ops fp5510_subdev_ops = { };

static int fp5510_init_controls(struct fp5510 *p)
{
	u32 def = min(default_focus, (unsigned int)FP5510_MAX_FOCUS_POS);

	v4l2_ctrl_handler_init(&p->handler, 1);

	p->focus = v4l2_ctrl_new_std(&p->handler, &fp5510_ctrl_ops,
				     V4L2_CID_FOCUS_ABSOLUTE, 0,
				     FP5510_MAX_FOCUS_POS, 1, def);
	if (p->handler.error) {
		v4l2_ctrl_handler_free(&p->handler);
		return p->handler.error;
	}
	p->sd.ctrl_handler = &p->handler;
	return 0;
}

static int fp5510_probe(struct i2c_client *client)
{
	struct fp5510 *p;
	int ret;

	p = devm_kzalloc(&client->dev, sizeof(*p), GFP_KERNEL);
	if (!p)
		return -ENOMEM;

	p->dev = &client->dev;
	mutex_init(&p->lock);
	INIT_DELAYED_WORK(&p->resume_work, fp5510_resume_work_fn);
	p->vcc = devm_regulator_get(&client->dev, "vcc");
	if (IS_ERR(p->vcc))
		return dev_err_probe(&client->dev, PTR_ERR(p->vcc),
				     "getting vcc regulator\n");

	v4l2_i2c_subdev_init(&p->sd, client, &fp5510_subdev_ops);
	p->sd.flags |= V4L2_SUBDEV_FL_HAS_DEVNODE;
	p->sd.internal_ops = &fp5510_internal_ops;
	p->sd.entity.function = MEDIA_ENT_F_LENS;

	ret = fp5510_init_controls(p);
	if (ret)
		return ret;

	ret = media_entity_pads_init(&p->sd.entity, 0, NULL);
	if (ret)
		goto err_ctrl;

	pm_runtime_set_suspended(&client->dev);
	pm_runtime_enable(&client->dev);
	pm_runtime_set_autosuspend_delay(&client->dev, 1000);
	pm_runtime_use_autosuspend(&client->dev);

	ret = v4l2_async_register_subdev(&p->sd);
	if (ret)
		goto err_pm;

	return 0;

err_pm:
	pm_runtime_disable(&client->dev);
err_ctrl:
	v4l2_ctrl_handler_free(&p->handler);
	media_entity_cleanup(&p->sd.entity);
	return ret;
}

static void fp5510_remove(struct i2c_client *client)
{
	struct v4l2_subdev *sd = i2c_get_clientdata(client);
	struct fp5510 *p = to_fp5510(sd);

	v4l2_async_unregister_subdev(sd);
	cancel_delayed_work_sync(&p->resume_work);
	pm_runtime_disable(&client->dev);
	mutex_lock(&p->lock);
	if (!pm_runtime_status_suspended(&client->dev) || p->powered)
		fp5510_power_off(p);
	mutex_unlock(&p->lock);
	pm_runtime_set_suspended(&client->dev);
	v4l2_ctrl_handler_free(&p->handler);
	media_entity_cleanup(&p->sd.entity);
}

static const struct i2c_device_id fp5510_id_table[] = {
	{ FP5510_NAME },
	{ }
};
MODULE_DEVICE_TABLE(i2c, fp5510_id_table);

static const struct of_device_id fp5510_of_match[] = {
	{ .compatible = "fitipower,fp5510" },
	{ }
};
MODULE_DEVICE_TABLE(of, fp5510_of_match);

static const struct dev_pm_ops fp5510_pm_ops = {
	SYSTEM_SLEEP_PM_OPS(fp5510_sys_suspend, fp5510_sys_resume)
	RUNTIME_PM_OPS(fp5510_suspend, fp5510_resume, NULL)
};

static struct i2c_driver fp5510_i2c_driver = {
	.driver = {
		.name = FP5510_NAME,
		.pm = pm_sleep_ptr(&fp5510_pm_ops),
		.of_match_table = fp5510_of_match,
	},
	.probe = fp5510_probe,
	.remove = fp5510_remove,
	.id_table = fp5510_id_table,
};
module_i2c_driver(fp5510_i2c_driver);

MODULE_AUTHOR("DBR-W00/DBR-W10 port");
MODULE_DESCRIPTION("Fitipower FP5510 VCM driver with hyperfocal power-on default");
MODULE_LICENSE("GPL");

