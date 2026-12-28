// SPDX-License-Identifier: GPL-2.0
/*
 * SK Hynix HI846 8MP front camera sensor driver for Huawei MatePad 11 2023 (DBR-W10)
 * Uses stock 24 MHz MCLK 4-lane MIPI CSI-2 register tables (c417uvo_m0a0)
 * and handles SM8250 TLMM EGPIO ownership claim for gpio153 (CAM_FRONT_VDIG).
 */
#include <linux/clk.h>
#include <linux/delay.h>
#include <linux/gpio/consumer.h>
#include <linux/i2c.h>
#include <linux/io.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/pm_runtime.h>
#include <linux/regulator/consumer.h>
#include <linux/unaligned.h>
#include <media/v4l2-ctrls.h>
#include <media/v4l2-device.h>
#include <media/v4l2-fwnode.h>
#include <media/v4l2-subdev.h>

#include "hi846_dbr_regs.h"

static int rotation = 0;
module_param(rotation, int, 0444);
MODULE_PARM_DESC(rotation, "Sensor rotation override in degrees (0/90/180/270, -1 = use DT)");

#define HI846_MEDIA_BUS_FORMAT		MEDIA_BUS_FMT_SGBRG10_1X10
#define HI846_REG_FLL			0x0006
#define HI846_FLL_MAX			0xffff
#define HI846_REG_LLP			0x0008
#define HI846_REG_EXPOSURE		0x0074
#define HI846_EXPOSURE_MIN		6
#define HI846_EXPOSURE_MAX_MARGIN	6
#define HI846_REG_ANALOG_GAIN		0x0077
#define HI846_ANAL_GAIN_MIN		0
#define HI846_ANAL_GAIN_MAX		240
#define HI846_REG_MWB_GR_GAIN_H		0x0078
#define HI846_REG_MWB_GB_GAIN_H		0x007a
#define HI846_REG_MWB_R_GAIN_H		0x007c
#define HI846_REG_MWB_B_GAIN_H		0x007e
#define HI846_DGTL_GAIN_MIN		512
#define HI846_DGTL_GAIN_MAX		8191
#define HI846_DGTL_GAIN_DEFAULT		512
#define HI846_REG_STREAM_CTRL		0x0a00
#define HI846_REG_CHIP_ID_L		0x0f16
#define HI846_REG_CHIP_ID_H		0x0f17
#define HI846_CHIP_ID_L			0x46
#define HI846_CHIP_ID_H			0x08

/* SM8250 TLMM WEST tile GPIO153 (CAM_FRONT_VDIG) EGPIO ownership bits */
#define SM8250_TLMM_GPIO153_CFG_PHYS	0x0f199000ULL
#define TLMM_EGPIO_PRESENT		BIT(11)
#define TLMM_EGPIO_ENABLE		BIT(12)

struct hi846_mode {
	u32 width;
	u32 height;
	u32 llp;        /* effective pixels/line at pixel_rate */
	u32 fll;        /* default frame length lines */
	u32 link_freq_idx;
	u64 pixel_rate;
	const struct hi846_reg16 *regs;
	u32 num_regs;
	struct v4l2_rect crop;
};

static const s64 hi846_link_freqs[] = {
	[0] = 360000000ULL, /* 720 Mbps/lane x 4 = 288 MPix/s (3264x2448 & 3264x1840 @ 30fps) */
	[1] = 180000000ULL, /* 360 Mbps/lane x 4 = 144 MPix/s (1632x1224 @ 30fps) */
};

static const struct hi846_mode hi846_modes[] = {
	{
		.width = 3264,
		.height = 2448,
		.llp = 3800,
		.fll = 2501,
		.link_freq_idx = 0,
		.pixel_rate = 288000000ULL,
		.regs = hi846_dbr_mode_3264x2448,
		.num_regs = ARRAY_SIZE(hi846_dbr_mode_3264x2448),
		.crop = { .left = 0, .top = 0, .width = 3264, .height = 2448 },
	},
	{
		.width = 3264,
		.height = 1840,
		.llp = 3800,
		.fll = 2501,
		.link_freq_idx = 0,
		.pixel_rate = 288000000ULL,
		.regs = hi846_dbr_mode_3264x1840,
		.num_regs = ARRAY_SIZE(hi846_dbr_mode_3264x1840),
		.crop = { .left = 0, .top = 304, .width = 3264, .height = 1840 },
	},
	{
		.width = 1632,
		.height = 1224,
		.llp = 1900,
		.fll = 2501,
		.link_freq_idx = 1,
		.pixel_rate = 144000000ULL,
		.regs = hi846_dbr_mode_1632x1224,
		.num_regs = ARRAY_SIZE(hi846_dbr_mode_1632x1224),
		.crop = { .left = 0, .top = 0, .width = 3264, .height = 2448 },
	},
};

static const char * const hi846_supply_names[] = {
	"vddio",
	"vdda",
	"vddd",
};
#define HI846_NUM_SUPPLIES ARRAY_SIZE(hi846_supply_names)

struct hi846 {
	struct v4l2_subdev sd;
	struct media_pad pad;
	struct v4l2_ctrl_handler ctrl_handler;
	struct v4l2_ctrl *link_freq;
	struct v4l2_ctrl *pixel_rate;
	struct v4l2_ctrl *hblank;
	struct v4l2_ctrl *vblank;
	struct v4l2_ctrl *exposure;
	struct clk *clock;
	struct gpio_desc *rst_gpio;
	struct regulator_bulk_data supplies[HI846_NUM_SUPPLIES];
	void __iomem *gpio153_cfg;
	const struct hi846_mode *cur_mode;
	struct mutex mutex;
	bool streaming;
};

static inline struct hi846 *to_hi846(struct v4l2_subdev *sd)
{
	return container_of(sd, struct hi846, sd);
}

static void hi846_claim_egpio153(struct hi846 *hi846)
{
	u32 val;

	if (!hi846->gpio153_cfg)
		return;
	val = readl(hi846->gpio153_cfg);
	if ((val & TLMM_EGPIO_PRESENT) && !(val & TLMM_EGPIO_ENABLE)) {
		val |= TLMM_EGPIO_ENABLE;
		writel(val, hi846->gpio153_cfg);
		(void)readl(hi846->gpio153_cfg);
	}
}

static int hi846_read_reg8(struct hi846 *hi846, u16 reg, u8 *val)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	u8 addr_buf[2];
	struct i2c_msg msgs[2] = {
		{ .addr = client->addr, .flags = 0, .len = 2, .buf = addr_buf },
		{ .addr = client->addr, .flags = I2C_M_RD, .len = 1, .buf = val },
	};
	int ret;

	put_unaligned_be16(reg, addr_buf);
	ret = i2c_transfer(client->adapter, msgs, 2);
	if (ret != 2) {
		dev_err(&client->dev, "i2c read 0x%04x failed: %d\n", reg, ret);
		return ret < 0 ? ret : -EIO;
	}
	return 0;
}

static int hi846_write_reg8(struct hi846 *hi846, u16 reg, u8 val)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	u8 buf[3] = { reg >> 8, reg & 0xff, val };
	int ret;

	ret = i2c_master_send(client, buf, sizeof(buf));
	if (ret != sizeof(buf)) {
		dev_err(&client->dev, "i2c write8 0x%04x failed: %d\n", reg, ret);
		return ret < 0 ? ret : -EIO;
	}
	return 0;
}

static int hi846_write_reg16(struct hi846 *hi846, u16 reg, u16 val)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	u8 buf[4];
	int ret;

	put_unaligned_be16(reg, buf);
	put_unaligned_be16(val, buf + 2);
	ret = i2c_master_send(client, buf, sizeof(buf));
	if (ret != sizeof(buf)) {
		dev_err(&client->dev, "i2c write16 0x%04x=0x%04x failed: %d\n",
			reg, val, ret);
		return ret < 0 ? ret : -EIO;
	}
	return 0;
}

static int hi846_write_table(struct hi846 *hi846,
			     const struct hi846_reg16 *regs, u32 count)
{
	u32 i;
	int ret;

	for (i = 0; i < count; i++) {
		ret = hi846_write_reg16(hi846, regs[i].addr, regs[i].val);
		if (ret)
			return ret;
	}
	return 0;
}

static int hi846_power_on(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct hi846 *hi846 = to_hi846(sd);
	int ret;

	/* Ensure APPS TLMM owns gpio153 (CAM_FRONT_VDIG) before enabling regulator */
	hi846_claim_egpio153(hi846);

	if (hi846->rst_gpio)
		gpiod_set_value_cansleep(hi846->rst_gpio, 1); /* assert active-low reset */
	usleep_range(1000, 2000);

	ret = regulator_bulk_enable(HI846_NUM_SUPPLIES, hi846->supplies);
	if (ret < 0)
		return ret;

	/* Re-assert EGPIO ownership in case regulator_enable reconfigured direction */
	hi846_claim_egpio153(hi846);
	usleep_range(2000, 3000);

	ret = clk_prepare_enable(hi846->clock);
	if (ret < 0) {
		regulator_bulk_disable(HI846_NUM_SUPPLIES, hi846->supplies);
		return ret;
	}
	usleep_range(2000, 3000);

	if (hi846->rst_gpio)
		gpiod_set_value_cansleep(hi846->rst_gpio, 0); /* deassert reset (high) */
	msleep(10);

	return 0;
}

static int hi846_power_off(struct device *dev)
{
	struct v4l2_subdev *sd = dev_get_drvdata(dev);
	struct hi846 *hi846 = to_hi846(sd);

	if (hi846->rst_gpio)
		gpiod_set_value_cansleep(hi846->rst_gpio, 1);
	usleep_range(1000, 2000);
	clk_disable_unprepare(hi846->clock);
	usleep_range(1000, 2000);
	regulator_bulk_disable(HI846_NUM_SUPPLIES, hi846->supplies);
	return 0;
}

static int hi846_identify(struct hi846 *hi846)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	u8 lo = 0, hi = 0;
	int ret;

	ret = hi846_read_reg8(hi846, HI846_REG_CHIP_ID_L, &lo);
	if (ret)
		return ret;
	ret = hi846_read_reg8(hi846, HI846_REG_CHIP_ID_H, &hi);
	if (ret)
		return ret;
	if (lo != HI846_CHIP_ID_L || hi != HI846_CHIP_ID_H) {
		dev_err(&client->dev, "chip id mismatch: 0x%02x%02x (expect 0x0846)\n",
			hi, lo);
		return -ENXIO;
	}
	dev_info(&client->dev, "HI846 detected (id=0x%02x%02x, 24MHz 4-lane)\n",
		 hi, lo);
	return 0;
}

static int hi846_set_ctrl(struct v4l2_ctrl *ctrl)
{
	struct hi846 *hi846 = container_of(ctrl->handler, struct hi846, ctrl_handler);
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	s64 exp_max;
	int ret = 0;

	if (ctrl->id == V4L2_CID_VBLANK) {
		exp_max = hi846->cur_mode->height + ctrl->val - HI846_EXPOSURE_MAX_MARGIN;
		__v4l2_ctrl_modify_range(hi846->exposure, HI846_EXPOSURE_MIN,
					 exp_max, 1, exp_max);
	}

	if (!pm_runtime_get_if_in_use(&client->dev))
		return 0;

	switch (ctrl->id) {
	case V4L2_CID_ANALOGUE_GAIN:
		ret = hi846_write_reg8(hi846, HI846_REG_ANALOG_GAIN, ctrl->val);
		break;
	case V4L2_CID_DIGITAL_GAIN:
		ret = hi846_write_reg16(hi846, HI846_REG_MWB_GR_GAIN_H, ctrl->val);
		if (!ret) ret = hi846_write_reg16(hi846, HI846_REG_MWB_GB_GAIN_H, ctrl->val);
		if (!ret) ret = hi846_write_reg16(hi846, HI846_REG_MWB_R_GAIN_H, ctrl->val);
		if (!ret) ret = hi846_write_reg16(hi846, HI846_REG_MWB_B_GAIN_H, ctrl->val);
		break;
	case V4L2_CID_EXPOSURE: {
		u32 shutter = clamp_t(u32, ctrl->val, HI846_EXPOSURE_MIN,
				      HI846_FLL_MAX - HI846_EXPOSURE_MAX_MARGIN);
		u32 fll = hi846->cur_mode->height + hi846->vblank->val;
		if (shutter > fll - HI846_EXPOSURE_MAX_MARGIN)
			fll = min_t(u32, HI846_FLL_MAX, shutter + HI846_EXPOSURE_MAX_MARGIN);
		ret = hi846_write_reg16(hi846, HI846_REG_FLL, fll);
		if (!ret)
			ret = hi846_write_reg16(hi846, HI846_REG_EXPOSURE, shutter);
		break;
	}
	case V4L2_CID_VBLANK:
		ret = hi846_write_reg16(hi846, HI846_REG_FLL,
					hi846->cur_mode->height + ctrl->val);
		break;
	default:
		ret = -EINVAL;
		break;
	}

	pm_runtime_put(&client->dev);
	return ret;
}

static const struct v4l2_ctrl_ops hi846_ctrl_ops = {
	.s_ctrl = hi846_set_ctrl,
};

static int hi846_init_controls(struct hi846 *hi846)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	struct v4l2_ctrl_handler *hdl = &hi846->ctrl_handler;
	struct v4l2_fwnode_device_properties props;
	const struct hi846_mode *m = hi846->cur_mode;
	s64 vblank_def, hblank, exp_max;
	int ret;

	v4l2_ctrl_handler_init(hdl, 10);

	hi846->link_freq = v4l2_ctrl_new_int_menu(hdl, &hi846_ctrl_ops,
						  V4L2_CID_LINK_FREQ,
						  ARRAY_SIZE(hi846_link_freqs) - 1,
						  m->link_freq_idx,
						  hi846_link_freqs);
	if (hi846->link_freq)
		hi846->link_freq->flags |= V4L2_CTRL_FLAG_READ_ONLY;

	hi846->pixel_rate = v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops,
					      V4L2_CID_PIXEL_RATE,
					      hi846_modes[2].pixel_rate,
					      hi846_modes[0].pixel_rate,
					      1, m->pixel_rate);
	if (hi846->pixel_rate)
		hi846->pixel_rate->flags |= V4L2_CTRL_FLAG_READ_ONLY;

	hblank = m->llp - m->width;
	hi846->hblank = v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops,
					  V4L2_CID_HBLANK, hblank, hblank, 1, hblank);
	if (hi846->hblank)
		hi846->hblank->flags |= V4L2_CTRL_FLAG_READ_ONLY;

	vblank_def = m->fll - m->height;
	hi846->vblank = v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops,
					  V4L2_CID_VBLANK, vblank_def,
					  HI846_FLL_MAX - m->height, 1, vblank_def);

	v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops, V4L2_CID_ANALOGUE_GAIN,
			  HI846_ANAL_GAIN_MIN, HI846_ANAL_GAIN_MAX, 1, 0);

	v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops, V4L2_CID_DIGITAL_GAIN,
			  HI846_DGTL_GAIN_MIN, HI846_DGTL_GAIN_MAX, 1,
			  HI846_DGTL_GAIN_DEFAULT);

	exp_max = m->fll - HI846_EXPOSURE_MAX_MARGIN;
	hi846->exposure = v4l2_ctrl_new_std(hdl, &hi846_ctrl_ops,
					    V4L2_CID_EXPOSURE,
					    HI846_EXPOSURE_MIN, exp_max, 1, exp_max);

	if (hdl->error) {
		ret = hdl->error;
		goto err;
	}

	ret = v4l2_fwnode_device_parse(&client->dev, &props);
	if (ret)
		goto err;

	if (rotation >= 0)
		props.rotation = rotation;
	ret = v4l2_ctrl_new_fwnode_properties(hdl, &hi846_ctrl_ops, &props);
	if (ret)
		goto err;

	hi846->sd.ctrl_handler = hdl;
	return 0;

err:
	v4l2_ctrl_handler_free(hdl);
	return ret;
}

static int hi846_start_streaming(struct hi846 *hi846)
{
	struct i2c_client *client = v4l2_get_subdevdata(&hi846->sd);
	int ret;

	ret = hi846_write_table(hi846, hi846_dbr_init_regs,
				ARRAY_SIZE(hi846_dbr_init_regs));
	if (ret) {
		dev_err(&client->dev, "failed to write init table: %d\n", ret);
		return ret;
	}

	ret = hi846_write_table(hi846, hi846->cur_mode->regs,
				hi846->cur_mode->num_regs);
	if (ret) {
		dev_err(&client->dev, "failed to write mode table: %d\n", ret);
		return ret;
	}

	ret = __v4l2_ctrl_handler_setup(hi846->sd.ctrl_handler);
	if (ret)
		return ret;

	ret = hi846_write_reg16(hi846, HI846_REG_STREAM_CTRL, 0x0100);
	if (ret)
		return ret;

	hi846->streaming = true;
	return 0;
}

static void hi846_stop_streaming(struct hi846 *hi846)
{
	hi846_write_reg16(hi846, HI846_REG_STREAM_CTRL, 0x0000);
	hi846->streaming = false;
}

static int hi846_set_stream(struct v4l2_subdev *sd, int enable)
{
	struct hi846 *hi846 = to_hi846(sd);
	struct i2c_client *client = v4l2_get_subdevdata(sd);
	int ret = 0;

	mutex_lock(&hi846->mutex);
	if (enable) {
		ret = pm_runtime_resume_and_get(&client->dev);
		if (ret < 0)
			goto out;
		ret = hi846_start_streaming(hi846);
		if (ret) {
			hi846_stop_streaming(hi846);
			pm_runtime_put(&client->dev);
		}
	} else {
		hi846_stop_streaming(hi846);
		pm_runtime_put(&client->dev);
	}
out:
	mutex_unlock(&hi846->mutex);
	return ret;
}

static void hi846_fill_fmt(const struct hi846_mode *m, struct v4l2_mbus_framefmt *mf)
{
	mf->width = m->width;
	mf->height = m->height;
	mf->code = HI846_MEDIA_BUS_FORMAT;
	mf->field = V4L2_FIELD_NONE;
	mf->colorspace = V4L2_COLORSPACE_RAW;
	mf->ycbcr_enc = V4L2_YCBCR_ENC_DEFAULT;
	mf->quantization = V4L2_QUANTIZATION_FULL_RANGE;
	mf->xfer_func = V4L2_XFER_FUNC_NONE;
}

static int hi846_enum_mbus_code(struct v4l2_subdev *sd,
				struct v4l2_subdev_state *sd_state,
				struct v4l2_subdev_mbus_code_enum *code)
{
	if (code->index > 0)
		return -EINVAL;
	code->code = HI846_MEDIA_BUS_FORMAT;
	return 0;
}

static int hi846_enum_frame_size(struct v4l2_subdev *sd,
				 struct v4l2_subdev_state *sd_state,
				 struct v4l2_subdev_frame_size_enum *fse)
{
	if (fse->index >= ARRAY_SIZE(hi846_modes))
		return -EINVAL;
	if (fse->code != HI846_MEDIA_BUS_FORMAT)
		return -EINVAL;
	fse->min_width = hi846_modes[fse->index].width;
	fse->max_width = fse->min_width;
	fse->min_height = hi846_modes[fse->index].height;
	fse->max_height = fse->min_height;
	return 0;
}

static int hi846_get_fmt(struct v4l2_subdev *sd,
			 struct v4l2_subdev_state *sd_state,
			 struct v4l2_subdev_format *fmt)
{
	struct hi846 *hi846 = to_hi846(sd);

	mutex_lock(&hi846->mutex);
	if (fmt->which == V4L2_SUBDEV_FORMAT_TRY)
		fmt->format = *v4l2_subdev_state_get_format(sd_state, fmt->pad);
	else
		hi846_fill_fmt(hi846->cur_mode, &fmt->format);
	mutex_unlock(&hi846->mutex);
	return 0;
}

static int hi846_set_fmt(struct v4l2_subdev *sd,
			 struct v4l2_subdev_state *sd_state,
			 struct v4l2_subdev_format *fmt)
{
	struct hi846 *hi846 = to_hi846(sd);
	const struct hi846_mode *mode;

	mode = v4l2_find_nearest_size(hi846_modes, ARRAY_SIZE(hi846_modes),
				      width, height,
				      fmt->format.width, fmt->format.height);

	mutex_lock(&hi846->mutex);
	hi846_fill_fmt(mode, &fmt->format);
	if (fmt->which == V4L2_SUBDEV_FORMAT_TRY) {
		*v4l2_subdev_state_get_format(sd_state, fmt->pad) = fmt->format;
	} else {
		s64 hblank, vblank_def, exp_max;

		hi846->cur_mode = mode;
		__v4l2_ctrl_s_ctrl(hi846->link_freq, mode->link_freq_idx);
		__v4l2_ctrl_s_ctrl_int64(hi846->pixel_rate, mode->pixel_rate);

		hblank = mode->llp - mode->width;
		__v4l2_ctrl_modify_range(hi846->hblank, hblank, hblank, 1, hblank);
		__v4l2_ctrl_s_ctrl(hi846->hblank, hblank);

		vblank_def = mode->fll - mode->height;
		__v4l2_ctrl_modify_range(hi846->vblank, vblank_def,
					 HI846_FLL_MAX - mode->height, 1, vblank_def);
		__v4l2_ctrl_s_ctrl(hi846->vblank, vblank_def);

		exp_max = mode->fll - HI846_EXPOSURE_MAX_MARGIN;
		__v4l2_ctrl_modify_range(hi846->exposure, HI846_EXPOSURE_MIN,
					 exp_max, 1, exp_max);
	}
	mutex_unlock(&hi846->mutex);
	return 0;
}

static int hi846_get_selection(struct v4l2_subdev *sd,
			       struct v4l2_subdev_state *sd_state,
			       struct v4l2_subdev_selection *sel)
{
	struct hi846 *hi846 = to_hi846(sd);

	switch (sel->target) {
	case V4L2_SEL_TGT_CROP:
	case V4L2_SEL_TGT_CROP_DEFAULT:
		mutex_lock(&hi846->mutex);
		sel->r = hi846->cur_mode->crop;
		mutex_unlock(&hi846->mutex);
		return 0;
	case V4L2_SEL_TGT_CROP_BOUNDS:
	case V4L2_SEL_TGT_NATIVE_SIZE:
		sel->r.left = 0;
		sel->r.top = 0;
		sel->r.width = 3264;
		sel->r.height = 2448;
		return 0;
	default:
		return -EINVAL;
	}
}

static int hi846_init_state(struct v4l2_subdev *sd,
			    struct v4l2_subdev_state *sd_state)
{
	struct hi846 *hi846 = to_hi846(sd);
	struct v4l2_mbus_framefmt *mf = v4l2_subdev_state_get_format(sd_state, 0);

	mutex_lock(&hi846->mutex);
	hi846_fill_fmt(hi846->cur_mode, mf);
	mutex_unlock(&hi846->mutex);
	return 0;
}

static const struct v4l2_subdev_video_ops hi846_video_ops = {
	.s_stream = hi846_set_stream,
};

static const struct v4l2_subdev_pad_ops hi846_pad_ops = {
	.enum_mbus_code = hi846_enum_mbus_code,
	.enum_frame_size = hi846_enum_frame_size,
	.get_fmt = hi846_get_fmt,
	.set_fmt = hi846_set_fmt,
	.get_selection = hi846_get_selection,
};

static const struct v4l2_subdev_ops hi846_subdev_ops = {
	.video = &hi846_video_ops,
	.pad = &hi846_pad_ops,
};

static const struct v4l2_subdev_internal_ops hi846_internal_ops = {
	.init_state = hi846_init_state,
};

static const struct media_entity_operations hi846_entity_ops = {
	.link_validate = v4l2_subdev_link_validate,
};

static int hi846_probe(struct i2c_client *client)
{
	struct device *dev = &client->dev;
	struct hi846 *hi846;
	int i, ret;

	hi846 = devm_kzalloc(dev, sizeof(*hi846), GFP_KERNEL);
	if (!hi846)
		return -ENOMEM;

	mutex_init(&hi846->mutex);
	hi846->cur_mode = &hi846_modes[0];

	hi846->gpio153_cfg = devm_ioremap(dev, SM8250_TLMM_GPIO153_CFG_PHYS, 0x10);
	hi846_claim_egpio153(hi846);

	hi846->clock = devm_clk_get(dev, NULL);
	if (IS_ERR(hi846->clock))
		return dev_err_probe(dev, PTR_ERR(hi846->clock), "failed to get clock\n");

	clk_set_rate(hi846->clock, 24000000);

	hi846->rst_gpio = devm_gpiod_get_optional(dev, "reset", GPIOD_OUT_HIGH);
	if (IS_ERR(hi846->rst_gpio))
		return dev_err_probe(dev, PTR_ERR(hi846->rst_gpio), "failed to get reset gpio\n");

	for (i = 0; i < HI846_NUM_SUPPLIES; i++)
		hi846->supplies[i].supply = hi846_supply_names[i];
	ret = devm_regulator_bulk_get(dev, HI846_NUM_SUPPLIES, hi846->supplies);
	if (ret < 0)
		return dev_err_probe(dev, ret, "failed to get regulators\n");

	v4l2_i2c_subdev_init(&hi846->sd, client, &hi846_subdev_ops);
	hi846->sd.internal_ops = &hi846_internal_ops;

	ret = hi846_power_on(dev);
	if (ret)
		return ret;

	ret = hi846_identify(hi846);
	if (ret)
		goto err_power_off;

	ret = hi846_init_controls(hi846);
	if (ret)
		goto err_power_off;

	hi846->sd.flags |= V4L2_SUBDEV_FL_HAS_DEVNODE;
	hi846->sd.entity.ops = &hi846_entity_ops;
	hi846->sd.entity.function = MEDIA_ENT_F_CAM_SENSOR;
	hi846->pad.flags = MEDIA_PAD_FL_SOURCE;

	ret = media_entity_pads_init(&hi846->sd.entity, 1, &hi846->pad);
	if (ret)
		goto err_ctrl;

	pm_runtime_set_active(dev);
	pm_runtime_enable(dev);
	pm_runtime_idle(dev);

	ret = v4l2_async_register_subdev_sensor(&hi846->sd);
	if (ret) {
		dev_err(dev, "failed to register async subdev: %d\n", ret);
		goto err_pm;
	}

	return 0;

err_pm:
	pm_runtime_disable(dev);
	pm_runtime_set_suspended(dev);
	media_entity_cleanup(&hi846->sd.entity);
err_ctrl:
	v4l2_ctrl_handler_free(&hi846->ctrl_handler);
err_power_off:
	hi846_power_off(dev);
	mutex_destroy(&hi846->mutex);
	return ret;
}

static void hi846_remove(struct i2c_client *client)
{
	struct v4l2_subdev *sd = i2c_get_clientdata(client);
	struct hi846 *hi846 = to_hi846(sd);

	v4l2_async_unregister_subdev(sd);
	media_entity_cleanup(&sd->entity);
	v4l2_ctrl_handler_free(&hi846->ctrl_handler);
	pm_runtime_disable(&client->dev);
	if (!pm_runtime_status_suspended(&client->dev))
		hi846_power_off(&client->dev);
	pm_runtime_set_suspended(&client->dev);
	mutex_destroy(&hi846->mutex);
}

static const struct dev_pm_ops hi846_pm_ops = {
	SET_RUNTIME_PM_OPS(hi846_power_off, hi846_power_on, NULL)
};

static const struct of_device_id hi846_of_match[] = {
	{ .compatible = "hynix,hi846" },
	{ }
};
MODULE_DEVICE_TABLE(of, hi846_of_match);

static struct i2c_driver hi846_i2c_driver = {
	.driver = {
		.name = "hi846",
		.pm = &hi846_pm_ops,
		.of_match_table = hi846_of_match,
	},
	.probe = hi846_probe,
	.remove = hi846_remove,
};
module_i2c_driver(hi846_i2c_driver);

MODULE_DESCRIPTION("SK Hynix HI846 front camera sensor driver (DBR-W10 24MHz)");
MODULE_LICENSE("GPL");
