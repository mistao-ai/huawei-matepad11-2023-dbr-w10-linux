// SPDX-License-Identifier: GPL-2.0-only
/*
 * DBR-W00 TFA9874 x4 speaker amplifier driver.
 *
 * Four NXP TFA9874 chips (revision 0x0c74) sit at i2c3 addresses 0x34..0x37
 * on PRIMARY_TDM_RX_0.  The initialization and power sequences are generated
 * from the device's ODM audio configuration.
 */

#include <linux/delay.h>
#include <linux/gpio/consumer.h>
#include <linux/i2c.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/regmap.h>
#include <sound/pcm_params.h>
#include <sound/soc.h>

#define DBR_TFA_MAX 4
#define DBR_TFA_REG_REV 0x03
#define DBR_TFA_REV_ID 0x0c74

struct dbr_tfa_op {
	u8 reg;
	u16 mask;
	u16 val;
	u8 delay_ms;
	u8 type;
};

#define DBR_TFA_OP_REG_WRITE	0
#define DBR_TFA_OP_DELAY_MS	2
#define DBR_TFA_OP_REG_RXORW	4
#define DBR_TFA_OP_REG_READ	5

struct dbr_tfa_priv {
	struct device *dev;
	struct regmap *map;
	struct mutex lock;
	unsigned int index;
	bool powered;
};

#include "dbr-tfa9874-tables.h"

static DEFINE_MUTEX(tfa_chips_lock);
static struct dbr_tfa_priv *tfa_chips[DBR_TFA_MAX];
static bool tfa_reset_done;

static const struct dbr_tfa_op *tfa_init_tables[DBR_TFA_MAX] = {
	dbr_tfa_init_chip_0, dbr_tfa_init_chip_1,
	dbr_tfa_init_chip_2, dbr_tfa_init_chip_3,
};
static const unsigned int tfa_init_counts[DBR_TFA_MAX] = {
	dbr_tfa_init_chip_0_count, dbr_tfa_init_chip_1_count,
	dbr_tfa_init_chip_2_count, dbr_tfa_init_chip_3_count,
};
static const struct dbr_tfa_op *tfa_on_tables[DBR_TFA_MAX] = {
	dbr_tfa_power_on_l_0, dbr_tfa_power_on_l_1,
	dbr_tfa_power_on_l_2, dbr_tfa_power_on_l_3,
};
static const unsigned int tfa_on_counts[DBR_TFA_MAX] = {
	dbr_tfa_power_on_l_0_count, dbr_tfa_power_on_l_1_count,
	dbr_tfa_power_on_l_2_count, dbr_tfa_power_on_l_3_count,
};
static const struct dbr_tfa_op *tfa_off_tables[DBR_TFA_MAX] = {
	dbr_tfa_power_off_l_0, dbr_tfa_power_off_l_1,
	dbr_tfa_power_off_l_2, dbr_tfa_power_off_l_3,
};
static const unsigned int tfa_off_counts[DBR_TFA_MAX] = {
	dbr_tfa_power_off_l_0_count, dbr_tfa_power_off_l_1_count,
	dbr_tfa_power_off_l_2_count, dbr_tfa_power_off_l_3_count,
};

static int dbr_tfa_exec(struct dbr_tfa_priv *p, const struct dbr_tfa_op *ops,
			unsigned int count)
{
	unsigned int i, value;
	int ret;

	for (i = 0; i < count; i++) {
		const struct dbr_tfa_op *op = &ops[i];

		ret = 0;
		switch (op->type) {
		case DBR_TFA_OP_REG_WRITE:
			if (op->mask == 0xffff)
				ret = regmap_write(p->map, op->reg, op->val);
			else
				ret = regmap_update_bits(p->map, op->reg,
							 op->mask, op->val);
			break;
		case DBR_TFA_OP_DELAY_MS:
			break;
		case DBR_TFA_OP_REG_RXORW:
			ret = regmap_read(p->map, op->val, &value);
			if (!ret)
				ret = regmap_write(p->map, op->reg,
						   value ^ op->mask);
			/* Unlock KEY2 (0xA1 = 0x005A) right after KEY1 (0xA0)
			 * so protected analog/boost/gain regs 0x53..0xC4 take effect.
			 */
			if (!ret && op->reg == 0xa0)
				ret = regmap_write(p->map, 0xa1, 0x005a);
			break;
		case DBR_TFA_OP_REG_READ:
			ret = regmap_read(p->map, op->reg, &value);
			break;
		default:
			ret = -EINVAL;
		}
		if (ret)
			return ret;
		if (op->delay_ms)
			msleep(op->delay_ms);
	}
	return 0;
}

static int dbr_tfa_power_on(struct dbr_tfa_priv *p)
{
	int ret = dbr_tfa_exec(p, tfa_on_tables[p->index],
			       tfa_on_counts[p->index]);

	if (!ret)
		p->powered = true;
	return ret;
}

static int dbr_tfa_power_off(struct dbr_tfa_priv *p)
{
	int ret = dbr_tfa_exec(p, tfa_off_tables[p->index],
			       tfa_off_counts[p->index]);

	p->powered = false;
	return ret;
}

static int dbr_tfa_hw_params(struct snd_pcm_substream *substream,
			     struct snd_pcm_hw_params *params,
			     struct snd_soc_dai *dai)
{
	return 0;
}

static int dbr_tfa_set_fmt(struct snd_soc_dai *dai, unsigned int fmt)
{
	return 0;
}

static int dbr_tfa_mute_stream(struct snd_soc_dai *dai, int mute, int stream)
{
	struct dbr_tfa_priv *p = dev_get_drvdata(dai->dev);
	int ret = 0;

	if (stream != SNDRV_PCM_STREAM_PLAYBACK)
		return 0;

	mutex_lock(&p->lock);
	if (mute && p->powered)
		ret = dbr_tfa_power_off(p);
	else if (!mute && !p->powered)
		ret = dbr_tfa_power_on(p);
	mutex_unlock(&p->lock);
	return ret;
}

static const struct snd_soc_dai_ops dbr_tfa_dai_ops = {
	.hw_params = dbr_tfa_hw_params,
	.set_fmt = dbr_tfa_set_fmt,
	.mute_stream = dbr_tfa_mute_stream,
	.no_capture_mute = 1,
};

static struct snd_soc_dai_driver dbr_tfa_dai = {
	.name = "tfa9874-aif",
	.playback = {
		.stream_name = "Speaker Playback",
		.channels_min = 1,
		.channels_max = 4,
		.rates = SNDRV_PCM_RATE_48000,
		.formats = SNDRV_PCM_FMTBIT_S16_LE | SNDRV_PCM_FMTBIT_S24_LE |
			   SNDRV_PCM_FMTBIT_S32_LE,
	},
	.ops = &dbr_tfa_dai_ops,
};

static const struct snd_soc_dapm_widget dbr_tfa_dapm_widgets[] = {
	SND_SOC_DAPM_AIF_IN("AIFIN", "Speaker Playback", 0, SND_SOC_NOPM, 0, 0),
	SND_SOC_DAPM_OUTPUT("OUT"),
};

static const struct snd_soc_dapm_route dbr_tfa_dapm_routes[] = {
	{ "OUT", NULL, "AIFIN" },
};

static const struct snd_soc_component_driver dbr_tfa_component = {
	.dapm_widgets = dbr_tfa_dapm_widgets,
	.num_dapm_widgets = ARRAY_SIZE(dbr_tfa_dapm_widgets),
	.dapm_routes = dbr_tfa_dapm_routes,
	.num_dapm_routes = ARRAY_SIZE(dbr_tfa_dapm_routes),
	.endianness = 1,
};

static const struct regmap_config dbr_tfa_regmap = {
	.reg_bits = 8,
	.val_bits = 16,
	.max_register = 0xff,
	.reg_format_endian = REGMAP_ENDIAN_LITTLE,
	.val_format_endian = REGMAP_ENDIAN_BIG,
};

static void dbr_tfa_clear_chip(void *data)
{
	struct dbr_tfa_priv *p = data;

	mutex_lock(&tfa_chips_lock);
	if (tfa_chips[p->index] == p) {
		if (p->powered)
			dbr_tfa_power_off(p);
		tfa_chips[p->index] = NULL;
	}
	mutex_unlock(&tfa_chips_lock);
}

static int dbr_tfa_probe(struct i2c_client *client)
{
	struct device *dev = &client->dev;
	struct dbr_tfa_priv *p;
	struct gpio_desc *rst = NULL;
	unsigned int index, rev = 0;
	int ret;

	ret = device_property_read_u32(dev, "huawei,pa-index", &index);
	if (ret || index >= DBR_TFA_MAX)
		return -EINVAL;

	p = devm_kzalloc(dev, sizeof(*p), GFP_KERNEL);
	if (!p)
		return -ENOMEM;
	p->dev = dev;
	p->index = index;
	mutex_init(&p->lock);
	p->map = devm_regmap_init_i2c(client, &dbr_tfa_regmap);
	if (IS_ERR(p->map))
		return dev_err_probe(dev, PTR_ERR(p->map), "regmap init failed\n");
	i2c_set_clientdata(client, p);

	mutex_lock(&tfa_chips_lock);
	if (tfa_chips[index]) {
		ret = -EBUSY;
		goto unlock;
	}
	if (index && !tfa_reset_done) {
		ret = -EPROBE_DEFER;
		goto unlock;
	}
	if (!tfa_reset_done) {
		rst = devm_gpiod_get_optional(dev, "reset", GPIOD_OUT_LOW);
		if (IS_ERR(rst)) {
			ret = PTR_ERR(rst);
			goto unlock;
		}
		if (!rst) {
			ret = -EINVAL;
			goto unlock;
		}
		/* TFA9874 reset is active high: pulse high, then leave low. */
		gpiod_set_value_cansleep(rst, 1);
		usleep_range(2000, 2500);
		gpiod_set_value_cansleep(rst, 0);
		usleep_range(2000, 2500);
		tfa_reset_done = true;
	}

	ret = regmap_read(p->map, DBR_TFA_REG_REV, &rev);
	if (ret || rev != DBR_TFA_REV_ID) {
		dev_err(dev, "TFA9874#%u revision mismatch (ret=%d rev=0x%04x)\n",
			index, ret, rev);
		ret = ret ?: -ENODEV;
		goto unlock;
	}
	ret = dbr_tfa_exec(p, tfa_init_tables[index], tfa_init_counts[index]);
	if (ret) {
		dev_err(dev, "TFA9874#%u init failed: %d\n", index, ret);
		goto unlock;
	}
	tfa_chips[index] = p;
	mutex_unlock(&tfa_chips_lock);

	ret = devm_add_action_or_reset(dev, dbr_tfa_clear_chip, p);
	if (ret)
		return ret;
	ret = devm_snd_soc_register_component(dev, &dbr_tfa_component,
					      &dbr_tfa_dai, 1);
	if (ret) {
		mutex_lock(&tfa_chips_lock);
		if (tfa_chips[index] == p)
			tfa_chips[index] = NULL;
		mutex_unlock(&tfa_chips_lock);
		return dev_err_probe(dev, ret, "ASoC component register failed\n");
	}
	dev_info(dev, "TFA9874 #%u ready (rev=0x%04x)\n", index, rev);
	return 0;

unlock:
	mutex_unlock(&tfa_chips_lock);
	return ret;
}

static const struct i2c_device_id dbr_tfa_id[] = {
	{ "dbr-tfa9874", 0 },
	{ }
};
MODULE_DEVICE_TABLE(i2c, dbr_tfa_id);

static const struct of_device_id dbr_tfa_of_match[] = {
	{ .compatible = "huawei,dbr-tfa9874" },
	{ }
};
MODULE_DEVICE_TABLE(of, dbr_tfa_of_match);

static struct i2c_driver dbr_tfa_driver = {
	.driver = {
		.name = "dbr-tfa9874",
		.of_match_table = dbr_tfa_of_match,
	},
	.probe = dbr_tfa_probe,
	.id_table = dbr_tfa_id,
};
module_i2c_driver(dbr_tfa_driver);

MODULE_DESCRIPTION("DBR-W00 TFA9874 x4 TDM speaker amplifier driver");
MODULE_AUTHOR("DBR-W00 port");
MODULE_LICENSE("GPL");
