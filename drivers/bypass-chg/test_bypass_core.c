#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "dby-chg-core.h"

static struct dby_chg_sample make_sample(int online, unsigned int en_reg,
					 int cap, int volt_uv, int curr_ua,
					 int temp_decic)
{
	struct dby_chg_sample s;
	memset(&s, 0, sizeof(s));
	s.reg[CHG_FLOAT] = DBY_CHG_FLOAT_VALUE;
	s.reg[CHG_USB] = online ? 1u : 0u;
	s.reg[CHG_HW_TEMP] = 0;
	s.reg[CHG_ENABLE] = en_reg;
	s.capacity = cap;
	s.voltage_uv = volt_uv;
	s.current_ua = curr_ua;
	s.temp_decic = temp_decic;
	return s;
}

int main(void)
{
	struct dby_chg_control c;
	struct dby_chg_state st;
	struct dby_chg_sample s;
	unsigned int reason = 0;
	enum dby_chg_action act;

	/* 1. Normal charging: bypass=0, limit=0 -> CHG_KEEP, want_enable=1 */
	memset(&c, 0, sizeof(c));
	memset(&st, 0, sizeof(st));
	s = make_sample(1, DBY_CHG_ENABLE_ON, 65, 3950000, 1800000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 0, 1000, &reason);
	assert(act == CHG_KEEP && c.want_enable == 1 && reason == 0);

	/* 2. Manual bypass ON at 65% -> CHG_OFF, watchdog still pets! */
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 1, 0, 2000, &reason);
	assert(act == CHG_OFF && c.want_enable == 0 && (reason & CHG_USER_BYPASS));
	assert(dby_chg_decide(&s, &st, 2000, 0, 0) == 0); /* watchdog MUST keep petting */
	dby_chg_toggle_attempt(&c, 2000);
	assert(dby_chg_toggle_result(&c, CHG_OFF, 0, DBY_CHG_ENABLE_OFF) == 0);
	assert(c.owned_off == 1);

	/* 3. Cooldown enforcement: turning bypass OFF at t=10s -> CHG_TOGGLE_WAIT */
	s.reg[CHG_ENABLE] = DBY_CHG_ENABLE_OFF;
	s.current_ua = -2000;
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 0, 10000, &reason);
	assert(act == CHG_KEEP && (reason & CHG_TOGGLE_WAIT));
	/* After 30s cooldown (t=32001ms) -> CHG_ON */
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 0, 32001, &reason);
	assert(act == CHG_ON && c.want_enable == 1 && reason == 0);
	dby_chg_toggle_attempt(&c, 32001);
	assert(dby_chg_toggle_result(&c, CHG_ON, 0, DBY_CHG_ENABLE_ON) == 0);
	assert(c.owned_off == 0);

	/* 4. Low-battery safety floor overrides manual bypass at <=20% and recovers at >=25% */
	s = make_sample(1, DBY_CHG_ENABLE_OFF, 20, 3720000, -500000, 300);
	c.owned_off = 1;
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 1, 0, 70000, &reason);
	assert(act == CHG_ON && c.bypass_low_batt == 1 && !(reason & CHG_USER_BYPASS));
	dby_chg_toggle_attempt(&c, 70000);
	assert(dby_chg_toggle_result(&c, CHG_ON, 0, DBY_CHG_ENABLE_ON) == 0);
	/* At 22%, still blocked by hysteresis */
	s = make_sample(1, DBY_CHG_ENABLE_ON, 22, 3790000, 1500000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 1, 0, 110000, &reason);
	assert(act == CHG_KEEP && c.bypass_low_batt == 1 && c.want_enable == 1);
	/* At 25% & 3.85V, floor clears and bypass engages again */
	s = make_sample(1, DBY_CHG_ENABLE_ON, 25, 3850000, 1500000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 1, 0, 150000, &reason);
	assert(act == CHG_OFF && c.bypass_low_batt == 0 && (reason & CHG_USER_BYPASS));

	/* 5. Charge limit 80% with 5% hysteresis (80% stop, 79..76% hold, 75% resume) */
	memset(&c, 0, sizeof(c));
	s = make_sample(1, DBY_CHG_ENABLE_ON, 79, 4120000, 1200000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 1000, &reason);
	assert(act == CHG_KEEP && c.limit_active == 0 && c.want_enable == 1);
	/* Hit 80% -> CHG_OFF */
	s = make_sample(1, DBY_CHG_ENABLE_ON, 80, 4140000, 1100000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 2000, &reason);
	assert(act == CHG_OFF && c.limit_active == 1 && (reason & CHG_USER_BYPASS));
	dby_chg_toggle_attempt(&c, 2000);
	assert(dby_chg_toggle_result(&c, CHG_OFF, 0, DBY_CHG_ENABLE_OFF) == 0);
	/* Drift to 76% -> stays OFF */
	s = make_sample(1, DBY_CHG_ENABLE_OFF, 76, 4050000, -2000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 40000, &reason);
	assert(act == CHG_KEEP && c.limit_active == 1 && c.want_enable == 0);
	/* Drop to 75% -> CHG_ON */
	s = make_sample(1, DBY_CHG_ENABLE_OFF, 75, 4020000, -2000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 80000, &reason);
	assert(act == CHG_ON && c.limit_active == 0 && c.want_enable == 1);
	dby_chg_toggle_attempt(&c, 80000);
	assert(dby_chg_toggle_result(&c, CHG_ON, 0, DBY_CHG_ENABLE_ON) == 0);

	/* 6. Unplug clears limit_active while preserving owned_off without CHG_UNOWNED */
	s = make_sample(1, DBY_CHG_ENABLE_ON, 82, 4150000, 1000000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 120000, &reason);
	assert(act == CHG_OFF && c.limit_active == 1);
	dby_chg_toggle_attempt(&c, 120000);
	assert(dby_chg_toggle_result(&c, CHG_OFF, 0, DBY_CHG_ENABLE_OFF) == 0);
	/* Unplug */
	s = make_sample(0, DBY_CHG_ENABLE_OFF, 82, 4100000, -900000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 130000, &reason);
	assert(act == CHG_KEEP && c.limit_active == 0 && c.owned_off == 1);
	/* Replug at 77% with 0x1042 still 0x00 -> cleanly re-enables ON */
	s = make_sample(1, DBY_CHG_ENABLE_OFF, 77, 4050000, -500000, 300);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 80, 160000, &reason);
	assert(act == CHG_ON && c.stopped == 0 && c.want_enable == 1);

	/* 7. Overtemp guard strictly wins over bypass=0 / low_batt */
	memset(&c, 0, sizeof(c));
	s = make_sample(1, DBY_CHG_ENABLE_ON, 15, 3600000, 1000000, 430);
	act = dby_chg_plan(&c, &s, &st, DBY_CHG_TEMP_MIN, DBY_CHG_TEMP_MAX, 0, 0, 1000, &reason);
	assert(act == CHG_OFF && (reason & CHG_BAD_TEMP) && c.want_enable == 0);

	/* 8. dby_chg_status reports Not charging when bypass holds 0x1042=0x00 (not full) */
	s = make_sample(1, DBY_CHG_ENABLE_OFF, 80, 4130000, -2400, 300);
	assert(dby_chg_status(&s, &st, 1) == CHG_NOT_CHARGING);

	/* 9. Parameter validators */
	assert(dby_chg_limit_valid(0) == 1);
	assert(dby_chg_limit_valid(49) == 0);
	assert(dby_chg_limit_valid(50) == 1);
	assert(dby_chg_limit_valid(80) == 1);
	assert(dby_chg_limit_valid(95) == 1);
	assert(dby_chg_limit_valid(96) == 0);
	assert(dby_chg_limit_valid(100) == 0);

	printf("ALL 9 BYPASS STATE MACHINE UNIT TESTS PASSED!\n");
	return 0;
}
