// SPDX-License-Identifier: GPL-2.0
/*
 * Everest ES7243E stereo audio ADC driver for Huawei MatePad 11 2023 (DBR-W10)
 *
 * Includes SM8250 TLMM EGPIO ownership claim for gpio159 (extern_adc_gpio_ctl)
 * so the physical microphone bias / analog switch pin actually drives HIGH,
 * plus ALSA mixer controls for PGA gain (0..14 -> 0..37.5 dB) and digital vol.
 */
#include <linux/i2c.h>
#include <linux/io.h>
#include <linux/module.h>
#include <linux/gpio/consumer.h>
#include <linux/delay.h>
#include <linux/regmap.h>
#include <sound/soc.h>

/* SM8250 TLMM WEST tile GPIO159 (extern_adc_gpio_ctl) EGPIO ownership bits */
#define SM8250_TLMM_GPIO159_CFG_PHYS	0x0f19f000ULL
#define TLMM_EGPIO_PRESENT		BIT(11)
#define TLMM_EGPIO_ENABLE		BIT(12)
#define TLMM_PULL_MASK			0x3U

static int pga_gain = 4;
module_param(pga_gain, int, 0644);
MODULE_PARM_DESC(pga_gain, "Initial ES7243E analog PGA gain code 0..14 (default 4 = +12 dB)");

struct es7243e_priv {
	struct regmap *regmap;
	void __iomem *gpio159_cfg;
};

struct es7243e_reg {
	u32 reg, mask, val, delay;
	u8 op;
};

/* Full vendor init sequence from DBR FDT (init_regs, op 1 writes) */
static const struct es7243e_reg init_regs[] = {
 {0x01,0xff,0x3a,0,1},{0x00,0xff,0x80,0,1},{0xf9,0xff,0x00,0,1},
 {0x04,0xff,0x02,0,1},{0x04,0xff,0x01,0,1},{0xf9,0xff,0x01,0,1},
 {0x00,0xff,0x1e,0,1},{0x01,0xff,0x00,0,1},{0x03,0xff,0x20,0,1},
 {0x0d,0xff,0x00,0,1},{0x04,0xff,0x03,0,1},{0x05,0xff,0x00,0,1},
 {0x06,0xff,0x04,0,1},{0x07,0xff,0x01,0,1},{0x08,0xff,0xff,0,1},
 {0x02,0xff,0x80,0,1},{0x09,0xff,0xca,0,1},{0x0a,0xff,0x85,0,1},
 {0x0b,0xff,0x2c,0,1},{0x0c,0xff,0x08,0,1},{0x0e,0xff,0xbf,0,1},
 {0x10,0xff,0x38,0,1},{0x11,0xff,0x16,0,1},{0x14,0xff,0x0c,0,1},
 {0x15,0xff,0x0c,0,1},{0x17,0xff,0x02,0,1},{0x18,0xff,0x26,0,1},
 {0x0f,0xff,0x80,0,1},{0x19,0xff,0x66,0,1},{0x1a,0xff,0x44,0,1},
 {0x1b,0xff,0x44,0,1},{0x1c,0xff,0x44,0,1},{0x1d,0xff,0x3c,0,1},
 {0x1e,0xff,0x0f,0,1},{0x1f,0xff,0x07,0,1},{0x20,0x10,0x10,0,1},
 {0x21,0x10,0x10,0,1},{0x00,0xff,0x80,0,1},{0x01,0xff,0x3a,0,1},
 {0x16,0xff,0x3f,0,1},{0x16,0xff,0x00,0,1},{0x04,0xff,0x02,10,1},
 {0x04,0xff,0x01,0,1},{0xf7,0xff,0x30,0,1},{0xf9,0xff,0x01,0,1},
 {0x16,0xff,0xff,0,1},{0x17,0xff,0x00,0,1},{0x01,0xff,0x38,0,1},
 {0x20,0x10,0x00,0,1},{0x21,0x10,0x00,0,1},{0x00,0xff,0x00,0,1},
 {0x00,0xff,0x1e,0,1},{0x01,0xff,0x30,0,1},{0x01,0xff,0x00,0,1},
};
static const struct es7243e_reg poweron_regs[] = {
 {0xf9,0xff,0x00,0,1},{0x04,0xff,0x03,0,1},{0x17,0xff,0x01,0,1},
 {0x20,0x10,0x10,0,1},{0x21,0x10,0x10,0,1},{0x00,0xff,0x80,0,1},
 {0x01,0xff,0x3a,0,1},{0x16,0xff,0x3f,0,1},{0x16,0xff,0x00,0,1},
};

static void es7243e_claim_egpio159(struct es7243e_priv *priv, struct device *dev)
{
	u32 cfg, new_cfg, io;

	if (!priv->gpio159_cfg)
		return;

	cfg = readl(priv->gpio159_cfg);
	new_cfg = cfg;
	if (cfg & TLMM_EGPIO_PRESENT)
		new_cfg |= TLMM_EGPIO_ENABLE;
	/* Match stock dtbo extern_adc_gpio_ctl_default: bias-no-pull */
	new_cfg &= ~TLMM_PULL_MASK;
	if (new_cfg != cfg) {
		writel(new_cfg, priv->gpio159_cfg);
		(void)readl(priv->gpio159_cfg);
	}
	io = readl(priv->gpio159_cfg + 4);
	dev_info(dev, "gpio159 EGPIO claim: CFG 0x%x -> 0x%x, IO=0x%x\n",
		 cfg, readl(priv->gpio159_cfg), io);
}

static void es7243e_apply(struct es7243e_priv *priv, const struct es7243e_reg *t, size_t n)
{
	size_t i;
	for (i = 0; i < n; i++) {
		if (t[i].mask == 0xff)
			regmap_write(priv->regmap, t[i].reg, t[i].val);
		else
			regmap_update_bits(priv->regmap, t[i].reg, t[i].mask, t[i].val);
		if (t[i].delay)
			msleep(t[i].delay);
	}
}

static int es7243e_set_fmt(struct snd_soc_dai *dai, unsigned int fmt)
{
	return 0;
}
static int es7243e_hw_params(struct snd_pcm_substream *substream,
			     struct snd_pcm_hw_params *params,
			     struct snd_soc_dai *dai)
{
	return 0;
}
static const struct snd_soc_dai_ops es7243e_dai_ops = {
	.set_fmt = es7243e_set_fmt,
	.hw_params = es7243e_hw_params,
};
static struct snd_soc_dai_driver es7243e_dai = {
	.name = "ES7243E HiFi",
	.capture = {
		.stream_name = "ES7243E Capture",
		.channels_min = 1,
		.channels_max = 2,
		.rates = SNDRV_PCM_RATE_48000,
		.formats = SNDRV_PCM_FMTBIT_S16_LE | SNDRV_PCM_FMTBIT_S24_LE | SNDRV_PCM_FMTBIT_S32_LE,
	},
	.ops = &es7243e_dai_ops,
};
static const struct snd_kcontrol_new es7243e_controls[] = {
	SOC_DOUBLE_R("ES7243E PGA Gain", 0x20, 0x21, 0, 14, 0),
	SOC_SINGLE("ES7243E Digital Volume", 0x0e, 0, 255, 0),
};
static const struct snd_soc_dapm_widget es7243e_dapm_widgets[] = {
	SND_SOC_DAPM_INPUT("AINL"),
	SND_SOC_DAPM_INPUT("AINR"),
	SND_SOC_DAPM_DAC("ADC", "ES7243E Capture", SND_SOC_NOPM, 0, 0),
};
static const struct snd_soc_dapm_route es7243e_dapm_routes[] = {
	{ "ADC", NULL, "AINL" },
	{ "ADC", NULL, "AINR" },
};
static const struct snd_soc_component_driver es7243e_component = {
	.name = "ES7243E",
	.controls = es7243e_controls,
	.num_controls = ARRAY_SIZE(es7243e_controls),
	.dapm_widgets = es7243e_dapm_widgets,
	.num_dapm_widgets = ARRAY_SIZE(es7243e_dapm_widgets),
	.dapm_routes = es7243e_dapm_routes,
	.num_dapm_routes = ARRAY_SIZE(es7243e_dapm_routes),
};

static const struct regmap_config es7243e_regmap_config = {
	.reg_bits = 8,
	.val_bits = 8,
	.max_register = 0xff,
};

static int es7243e_probe(struct i2c_client *client)
{
	struct es7243e_priv *priv;
	struct gpio_desc *pwr;
	unsigned int gain;
	int ret;

	priv = devm_kzalloc(&client->dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;
	priv->regmap = devm_regmap_init_i2c(client, &es7243e_regmap_config);
	if (IS_ERR(priv->regmap))
		return PTR_ERR(priv->regmap);
	i2c_set_clientdata(client, priv);

	/* Claim SM8250 TLMM EGPIO ownership on gpio159 before & after gpiod setup */
	priv->gpio159_cfg = devm_ioremap(&client->dev, SM8250_TLMM_GPIO159_CFG_PHYS, 0x10);
	es7243e_claim_egpio159(priv, &client->dev);

	pwr = devm_gpiod_get_optional(&client->dev, "power", GPIOD_OUT_HIGH);
	if (IS_ERR(pwr)) {
		dev_err(&client->dev, "failed to get power gpio: %ld\n", PTR_ERR(pwr));
		return PTR_ERR(pwr);
	}
	es7243e_claim_egpio159(priv, &client->dev);
	msleep(20);

	/* Vendor sequence: full init first, then the power-on/wake table */
	es7243e_apply(priv, init_regs, ARRAY_SIZE(init_regs));
	es7243e_apply(priv, poweron_regs, ARRAY_SIZE(poweron_regs));

	gain = (pga_gain < 0) ? 0 : (pga_gain > 14 ? 14 : (unsigned int)pga_gain);
	regmap_update_bits(priv->regmap, 0x20, 0x0f, gain);
	regmap_update_bits(priv->regmap, 0x21, 0x0f, gain);

	ret = devm_snd_soc_register_component(&client->dev, &es7243e_component,
					      &es7243e_dai, 1);
	if (ret)
		dev_err(&client->dev, "register component failed %d\n", ret);
	else
		dev_info(&client->dev, "ES7243E audio ADC initialized (EGPIO159 claimed, PGA=%u)\n", gain);
	return ret;
}

static const struct of_device_id es7243e_of_match[] = {
	{ .compatible = "everest,es7243e" },
	{ }
};
MODULE_DEVICE_TABLE(of, es7243e_of_match);
static const struct i2c_device_id es7243e_id[] = {
	{ "es7243e", 0 }, { }
};
MODULE_DEVICE_TABLE(i2c, es7243e_id);
static struct i2c_driver es7243e_driver = {
	.driver = { .name = "es7243e", .of_match_table = es7243e_of_match },
	.probe = es7243e_probe,
	.id_table = es7243e_id,
};
module_i2c_driver(es7243e_driver);
MODULE_DESCRIPTION("Everest ES7243E stereo ADC driver (DBR-W10 EGPIO159 fix)");
MODULE_LICENSE("GPL");
