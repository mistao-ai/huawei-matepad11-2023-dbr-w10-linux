// SPDX-License-Identifier: GPL-2.0
/*
 * DBR-W10 ILITEK TDDI Pen Probe & Touch-Stability Fix Module (v5)
 *
 * Fixes five root causes of finger touch loss, DPMS glitches & suspend hang on
 * Huawei MatePad 11 2023 (DBR-W10):
 *  1. In 240Hz M-Pencil mode (0xA6 0x01), alternating pen-only half-frames fill
 *     the 32x50 mutual-cap area with 0xFFFF. Skip 0xFFFF half-frames for finger
 *     tracking while still delivering all 240Hz frames to /proc/dbr_pen_frame.
 *  2. Guard against >50% global mutual-cap ADC baseline shifts with clean slot
 *     release and re-baselining.
 *  3. Auto-reload TDDI IRAM firmware cleanly if sustained invalid/ROM frames
 *     (0x98 0x81) are observed.
 *  4. v4 fix: Strict lock hierarchy (cmd_lock -> mask_irq -> fix_lock) to
 *     eliminate AB-BA deadlock between command/reload work and threaded IRQ.
 *  5. v5 fix: Register drm_panel_follower on spi14.0 (tchip,ilitek) with
 *     idempotent IRQ masking:
 *       - panel_unpreparing: cancel resume work, mask IRQ before panel rails
 *         drop, release all touch slots, and block SPI traffic while asleep.
 *       - panel_prepared: unmask IRQ immediately for instant wake touch, then
 *         verify frame flow after 120ms and auto-reload FW + restore 0xA6 mode
 *         immediately if TDDI stalled across the power cycle.
 */

#include <linux/module.h>
#include <linux/kernel.h>
#include <linux/proc_fs.h>
#include <linux/uaccess.h>
#include <linux/delay.h>
#include <linux/slab.h>
#include <linux/interrupt.h>
#include <linux/input.h>
#include <linux/input/mt.h>
#include <linux/of.h>
#include <linux/of_irq.h>
#include <linux/spi/spi.h>
#include <linux/mutex.h>
#include <linux/workqueue.h>
#include <linux/jiffies.h>
#include <linux/atomic.h>
#include <linux/poll.h>
#include <linux/wait.h>
#include <drm/drm_panel.h>

#define DBR_FRAME_LEN		4790
#define DBR_RAW_OFF		1573
#define DBR_MUT_COLS		32
#define DBR_MUT_ROWS		50
#define DBR_MUT_CELLS		(DBR_MUT_COLS * DBR_MUT_ROWS)
#define DBR_TOUCH_THR		400
#define DBR_TOUCH_PEAK		700
#define DBR_MATCH_DIST2		(300 * 300)
#define DBR_MAX_TOUCH		10

extern u8 dbr_frame_buf[DBR_FRAME_LEN];
extern int dbr_frame_count;
extern int core_spi_read_raw_full(u8 *buf, u16 len);
extern uint8_t core_fr_calc_checksum(uint8_t *pMsg, uint32_t nLength);
extern int dbr_ilitek_send_cmd2(u8 cmd, u8 val);
extern int dbr_ilitek_send_simple_cmd(u8 cmd);
extern int dbr_ilitek_fw_load(void);
extern int dbr_ilitek_start_scan(void);
extern void dbr_ilitek_frame_test(void);
extern void ilitek_platform_disable_irq(void);
extern void ilitek_platform_enable_irq(void);

struct dbr_comp {
	int x;
	int y;
	int weight;
};

static struct proc_dir_entry *proc_cmd;
static struct proc_dir_entry *proc_frame;

/*
 * Strict lock ordering:
 *   panel->follower_lock (DRM core) -> cmd_lock -> mask_irq_locked() -> fix_lock
 *
 * dbr_fix_irq_bottom() ONLY acquires fix_lock (never cmd_lock, never disable_irq).
 * Workqueues and procfs NEVER acquire panel->follower_lock.
 */
static DEFINE_MUTEX(cmd_lock);
static DEFINE_MUTEX(fix_lock);
static DEFINE_MUTEX(snap_lock);
static DECLARE_WAIT_QUEUE_HEAD(frame_wq);
static u8 *snap_buf;
static atomic_t module_exiting = ATOMIC_INIT(0);

static int fix_irq = -1;
static int fix_irq_owned;
static int fix_dev_id;
static bool irq_is_masked;
static bool panel_sleeping;
static struct device *ilitek_spi_dev;
static struct input_dev *fix_idev;
static u8 *fix_fbuf;

static struct drm_panel_follower panel_follower;
static bool panel_follower_added;

static u16 baseline[DBR_MUT_CELLS];
static u16 raw_mut[DBR_MUT_CELLS];
static u8 mask[DBR_MUT_CELLS];
static u8 vis[DBR_MUT_CELLS];
static u16 bfs_q[DBR_MUT_CELLS];
static int slot_active[DBR_MAX_TOUCH];
static int slot_x[DBR_MAX_TOUCH];
static int slot_y[DBR_MAX_TOUCH];
static int base_ready;
static u8 last_sub_mode;
static int bad_hdr_streak;
static unsigned long last_auto_reload;
static int saved_a6_mode = -1;

static struct work_struct auto_reload_work;
static struct delayed_work panel_resume_work;

/* Caller must hold cmd_lock */
static void mask_irq_locked(void)
{
	if (irq_is_masked)
		return;
	if (fix_irq_owned)
		disable_irq(fix_irq);
	else
		ilitek_platform_disable_irq();
	irq_is_masked = true;
}

/* Caller must hold cmd_lock */
static void unmask_irq_locked(void)
{
	if (!irq_is_masked)
		return;
	irq_is_masked = false;
	if (fix_irq_owned)
		enable_irq(fix_irq);
	else
		ilitek_platform_enable_irq();
}

static void release_all_slots_locked(void)
{
	int s;

	if (!fix_idev)
		return;
	for (s = 0; s < DBR_MAX_TOUCH; s++) {
		slot_active[s] = 0;
		input_mt_slot(fix_idev, s);
		input_mt_report_slot_state(fix_idev, MT_TOOL_FINGER, false);
	}
	input_report_key(fix_idev, BTN_TOUCH, 0);
	input_report_key(fix_idev, BTN_TOOL_FINGER, 0);
	input_sync(fix_idev);
}

static void reset_baseline_locked(void)
{
	base_ready = 0;
	release_all_slots_locked();
}

static void do_fw_reload_locked(const char *reason)
{
	int ret;

	pr_info("dbr_pen_probe: reloading ILITEK FW (%s)\n", reason);
	release_all_slots_locked();
	base_ready = 0;
	last_sub_mode = 0;
	bad_hdr_streak = 0;

	ret = dbr_ilitek_fw_load();
	pr_info("dbr_pen_probe: fw_load -> ret=%d\n", ret);
	if (ret == 0) {
		ret = dbr_ilitek_start_scan();
		pr_info("dbr_pen_probe: start_scan -> ret=%d\n", ret);
		if (ret == 0 && saved_a6_mode >= 0) {
			msleep(15);
			dbr_ilitek_send_cmd2(0xa6, (u8)saved_a6_mode);
			pr_info("dbr_pen_probe: restored cmd2 0xa6 0x%02x\n",
				saved_a6_mode);
		}
	}
}

static void auto_reload_fn(struct work_struct *work)
{
	mutex_lock(&cmd_lock);
	if (!fix_irq_owned || panel_sleeping || atomic_read(&module_exiting)) {
		mutex_unlock(&cmd_lock);
		return;
	}
	mask_irq_locked();
	mutex_lock(&fix_lock);
	msleep(5);
	do_fw_reload_locked("auto-recovery");
	msleep(5);
	mutex_unlock(&fix_lock);
	if (!panel_sleeping)
		unmask_irq_locked();
	mutex_unlock(&cmd_lock);
}

static void panel_resume_fn(struct work_struct *work)
{
	int c0, c1;

	if (atomic_read(&module_exiting))
		return;

	c0 = READ_ONCE(dbr_frame_count);
	msleep(30);
	if (atomic_read(&module_exiting))
		return;
	c1 = READ_ONCE(dbr_frame_count);

	mutex_lock(&cmd_lock);
	if (!fix_irq_owned || panel_sleeping || atomic_read(&module_exiting)) {
		mutex_unlock(&cmd_lock);
		return;
	}

	if (c1 == c0) {
		pr_info("dbr_pen_probe: no TDDI frames after panel wake (cnt=%d), reloading FW\n",
			c1);
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		do_fw_reload_locked("panel-prepared-stall");
		msleep(5);
		mutex_unlock(&fix_lock);
		if (!panel_sleeping)
			unmask_irq_locked();
	} else if (saved_a6_mode >= 0) {
		/* Ensure M-Pencil scan mode survives TDDI rail power cycle */
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		dbr_ilitek_send_cmd2(0xa6, (u8)saved_a6_mode);
		reset_baseline_locked();
		msleep(5);
		mutex_unlock(&fix_lock);
		if (!panel_sleeping)
			unmask_irq_locked();
		pr_info("dbr_pen_probe: panel wake ok (frames +%d), restored 0xa6 0x%02x\n",
			c1 - c0, saved_a6_mode);
	}
	mutex_unlock(&cmd_lock);
}

static int dbr_panel_unpreparing(struct drm_panel_follower *follower)
{
	cancel_delayed_work_sync(&panel_resume_work);

	mutex_lock(&cmd_lock);
	panel_sleeping = true;
	if (fix_irq_owned)
		mask_irq_locked();
	mutex_lock(&fix_lock);
	release_all_slots_locked();
	base_ready = 0;
	bad_hdr_streak = 0;
	mutex_unlock(&fix_lock);
	mutex_unlock(&cmd_lock);

	pr_info("dbr_pen_probe: panel unpreparing -> IRQ masked & slots released\n");
	return 0;
}

static int dbr_panel_prepared(struct drm_panel_follower *follower)
{
	bool was_sleeping;

	mutex_lock(&cmd_lock);
	was_sleeping = panel_sleeping;
	panel_sleeping = false;
	if (fix_irq_owned)
		unmask_irq_locked();
	mutex_unlock(&cmd_lock);

	if (was_sleeping && !atomic_read(&module_exiting)) {
		schedule_delayed_work(&panel_resume_work, msecs_to_jiffies(20));
		pr_info("dbr_pen_probe: panel prepared -> IRQ unmasked, resume check armed\n");
	} else {
		pr_info("dbr_pen_probe: panel follower attached (panel already prepared)\n");
	}
	return 0;
}

static const struct drm_panel_follower_funcs dbr_panel_follower_funcs = {
	.panel_prepared = dbr_panel_prepared,
	.panel_unpreparing = dbr_panel_unpreparing,
};

static void process_mut_touch_locked(const u8 *fbuf)
{
	int i, ncomp = 0, over_thr = 0;
	struct dbr_comp comps[DBR_MAX_TOUCH];
	int matched[DBR_MAX_TOUCH] = { 0 };
	int assigned[DBR_MAX_TOUCH] = { 0 };
	int any = 0;
	int c, s;

	if ((fbuf[DBR_RAW_OFF] == 0xFF && fbuf[DBR_RAW_OFF + 1] == 0xFF) ||
	    (fbuf[DBR_RAW_OFF + 2] == 0xFF && fbuf[DBR_RAW_OFF + 3] == 0xFF) ||
	    (fbuf[DBR_RAW_OFF + 1600] == 0xFF && fbuf[DBR_RAW_OFF + 1601] == 0xFF))
		return;

	last_sub_mode = fbuf[4];

	for (i = 0; i < DBR_MUT_CELLS; i++) {
		u16 v = ((u16)fbuf[DBR_RAW_OFF + 2 * i] << 8) |
			fbuf[DBR_RAW_OFF + 2 * i + 1];
		raw_mut[i] = v;
		if (base_ready && ((s32)baseline[i] - (s32)v) > DBR_TOUCH_THR)
			over_thr++;
	}

	if (base_ready && over_thr > (DBR_MUT_CELLS / 2)) {
		pr_info("dbr_pen_probe: global baseline shift (%d/%d cells), re-baselining\n",
			over_thr, DBR_MUT_CELLS);
		reset_baseline_locked();
	}

	for (i = 0; i < DBR_MUT_CELLS; i++) {
		u16 v = raw_mut[i];

		if (!base_ready) {
			baseline[i] = v;
		} else {
			s32 d = (s32)baseline[i] - (s32)v;

			if (d < 150) {
				s32 delta = (s32)v - (s32)baseline[i];

				if (delta > 1500)
					delta = 1500;
				if (delta < -1500)
					delta = -1500;
				baseline[i] = (u16)((s32)baseline[i] + (delta >> 4));
			}
		}
	}
	base_ready = 1;

	for (i = 0; i < DBR_MUT_CELLS; i++) {
		s32 d = (s32)baseline[i] - (s32)raw_mut[i];

		mask[i] = (d > DBR_TOUCH_THR) ? 1 : 0;
		vis[i] = 0;
	}

	for (i = 0; i < DBR_MUT_CELLS && ncomp < DBR_MAX_TOUCH; i++) {
		int head = 0, tail = 0;
		int cells = 0, peak = 0;
		s32 sw = 0;
		s64 sx = 0, sy = 0;

		if (!mask[i] || vis[i])
			continue;
		vis[i] = 1;
		bfs_q[tail++] = i;
		while (head < tail) {
			int cur = bfs_q[head++];
			int r = cur / DBR_MUT_COLS;
			int col = cur % DBR_MUT_COLS;
			s32 w = (s32)baseline[cur] - (s32)raw_mut[cur];
			int dr, dc;

			if (w < 0)
				w = 0;
			cells++;
			if (w > peak)
				peak = w;
			sw += w;
			sx += (s64)w * col;
			sy += (s64)w * r;

			for (dr = -1; dr <= 1; dr++) {
				for (dc = -1; dc <= 1; dc++) {
					int nr = r + dr, nc = col + dc, ni;

					if ((!dr && !dc) || nr < 0 ||
					    nr >= DBR_MUT_ROWS || nc < 0 ||
					    nc >= DBR_MUT_COLS)
						continue;
					ni = nr * DBR_MUT_COLS + nc;
					if (mask[ni] && !vis[ni]) {
						vis[ni] = 1;
						bfs_q[tail++] = ni;
					}
				}
			}
		}
		if (cells < 2 || peak < DBR_TOUCH_PEAK || sw <= 0)
			continue;
		comps[ncomp].x = (int)((sx * 1600) / (sw * DBR_MUT_COLS)) + 25;
		comps[ncomp].y = (int)((sy * 2560) / (sw * DBR_MUT_ROWS)) + 26;
		if (comps[ncomp].x < 0)
			comps[ncomp].x = 0;
		if (comps[ncomp].x > 1599)
			comps[ncomp].x = 1599;
		if (comps[ncomp].y < 0)
			comps[ncomp].y = 0;
		if (comps[ncomp].y > 2559)
			comps[ncomp].y = 2559;
		comps[ncomp].weight = peak;
		ncomp++;
	}

	if (!fix_idev)
		return;

	for (c = 0; c < ncomp; c++) {
		int best = -1;
		int bestd = DBR_MATCH_DIST2;

		for (s = 0; s < DBR_MAX_TOUCH; s++) {
			int dx, dy, d2;

			if (!slot_active[s] || matched[s])
				continue;
			dx = slot_x[s] - comps[c].x;
			dy = slot_y[s] - comps[c].y;
			d2 = dx * dx + dy * dy;
			if (d2 < bestd) {
				bestd = d2;
				best = s;
			}
		}
		if (best < 0) {
			for (s = 0; s < DBR_MAX_TOUCH; s++) {
				if (!slot_active[s] && !assigned[s]) {
					best = s;
					break;
				}
			}
		}
		if (best < 0)
			continue;
		assigned[best] = 1;
		matched[best] = 1;
		slot_active[best] = 1;
		slot_x[best] = comps[c].x;
		slot_y[best] = comps[c].y;
		any = 1;

		input_mt_slot(fix_idev, best);
		input_mt_report_slot_state(fix_idev, MT_TOOL_FINGER, true);
		input_report_abs(fix_idev, ABS_MT_POSITION_X, comps[c].x);
		input_report_abs(fix_idev, ABS_MT_POSITION_Y, comps[c].y);
	}

	for (s = 0; s < DBR_MAX_TOUCH; s++) {
		if (slot_active[s] && !matched[s]) {
			slot_active[s] = 0;
			input_mt_slot(fix_idev, s);
			input_mt_report_slot_state(fix_idev, MT_TOOL_FINGER, false);
		}
	}
	input_report_key(fix_idev, BTN_TOUCH, any);
	input_report_key(fix_idev, BTN_TOOL_FINGER, any);
	input_sync(fix_idev);
}

static irqreturn_t dbr_fix_irq_top(int irq, void *dev_id)
{
	return IRQ_WAKE_THREAD;
}

static irqreturn_t dbr_fix_irq_bottom(int irq, void *dev_id)
{
	int ret;

	mutex_lock(&fix_lock);
	ret = core_spi_read_raw_full(fix_fbuf, DBR_FRAME_LEN);
	if (ret != 0)
		goto out;

	if (fix_fbuf[1] != 0xA3 || fix_fbuf[3] != 0x5A) {
		bad_hdr_streak++;
		if (!atomic_read(&module_exiting) &&
		    ((fix_fbuf[0] == 0x98 && fix_fbuf[1] == 0x81) ||
		     (fix_fbuf[1] == 0x98 && fix_fbuf[2] == 0x81) ||
		     bad_hdr_streak >= 40) &&
		    time_after(jiffies, last_auto_reload + msecs_to_jiffies(3000))) {
			last_auto_reload = jiffies;
			bad_hdr_streak = 0;
			schedule_work(&auto_reload_work);
		}
		goto out;
	}

	if (core_fr_calc_checksum(fix_fbuf + 3, DBR_FRAME_LEN - 4) !=
	    fix_fbuf[DBR_FRAME_LEN - 1])
		goto out;

	bad_hdr_streak = 0;
	memcpy(dbr_frame_buf, fix_fbuf, DBR_FRAME_LEN);
	WRITE_ONCE(dbr_frame_count, READ_ONCE(dbr_frame_count) + 1);
	wake_up_interruptible(&frame_wq);

	process_mut_touch_locked(fix_fbuf);

out:
	mutex_unlock(&fix_lock);
	return IRQ_HANDLED;
}

static ssize_t pen_cmd_write(struct file *file, const char __user *ubuf,
			     size_t count, loff_t *ppos)
{
	char kbuf[64];
	unsigned int b0 = 0, b1 = 0;
	int n, ret;

	if (count == 0 || count >= sizeof(kbuf))
		return -EINVAL;
	if (copy_from_user(kbuf, ubuf, count))
		return -EFAULT;
	kbuf[count] = '\0';

	if (strncmp(kbuf, "test", 4) == 0) {
		if (mutex_lock_interruptible(&cmd_lock))
			return -ERESTARTSYS;
		if (panel_sleeping) {
			mutex_unlock(&cmd_lock);
			return count;
		}
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		dbr_ilitek_frame_test();
		msleep(5);
		mutex_unlock(&fix_lock);
		unmask_irq_locked();
		mutex_unlock(&cmd_lock);
		return count;
	}
	if (strncmp(kbuf, "reset_base", 10) == 0) {
		if (mutex_lock_interruptible(&fix_lock))
			return -ERESTARTSYS;
		reset_baseline_locked();
		mutex_unlock(&fix_lock);
		pr_info("dbr_pen_probe: baseline reset & slots released\n");
		return count;
	}
	if (strncmp(kbuf, "reload", 6) == 0) {
		if (mutex_lock_interruptible(&cmd_lock))
			return -ERESTARTSYS;
		if (panel_sleeping) {
			mutex_unlock(&cmd_lock);
			return count;
		}
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		do_fw_reload_locked("proc-cmd");
		msleep(5);
		mutex_unlock(&fix_lock);
		unmask_irq_locked();
		mutex_unlock(&cmd_lock);
		return count;
	}

	n = sscanf(kbuf, "%x %x", &b0, &b1);
	if (n == 2) {
		if (mutex_lock_interruptible(&cmd_lock))
			return -ERESTARTSYS;
		if (b0 == 0xa6)
			saved_a6_mode = (int)(b1 & 0xff);
		if (panel_sleeping) {
			mutex_unlock(&cmd_lock);
			return count;
		}
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		ret = dbr_ilitek_send_cmd2((u8)b0, (u8)b1);
		reset_baseline_locked();
		msleep(5);
		mutex_unlock(&fix_lock);
		unmask_irq_locked();
		mutex_unlock(&cmd_lock);
		pr_info("dbr_pen_probe: cmd2 0x%02x 0x%02x -> ret=%d\n", b0, b1, ret);
	} else if (n == 1) {
		if (mutex_lock_interruptible(&cmd_lock))
			return -ERESTARTSYS;
		if (panel_sleeping) {
			mutex_unlock(&cmd_lock);
			return count;
		}
		mask_irq_locked();
		mutex_lock(&fix_lock);
		msleep(5);
		ret = dbr_ilitek_send_simple_cmd((u8)b0);
		msleep(5);
		mutex_unlock(&fix_lock);
		unmask_irq_locked();
		mutex_unlock(&cmd_lock);
		pr_info("dbr_pen_probe: cmd1 0x%02x -> ret=%d\n", b0, ret);
	} else {
		return -EINVAL;
	}
	return count;
}

static int pen_frame_open(struct inode *inode, struct file *file)
{
	file->private_data = (void *)(uintptr_t)READ_ONCE(dbr_frame_count);
	return 0;
}

static __poll_t pen_frame_poll(struct file *file, poll_table *wait)
{
	int last = (int)(uintptr_t)file->private_data;

	poll_wait(file, &frame_wq, wait);
	if (READ_ONCE(dbr_frame_count) != last)
		return EPOLLIN | EPOLLRDNORM;
	return 0;
}

static ssize_t pen_frame_read(struct file *file, char __user *ubuf,
			      size_t count, loff_t *ppos)
{
	int cnt;
	size_t total = 4 + DBR_FRAME_LEN;
	ssize_t ret;

	if (*ppos >= total)
		return 0;
	if (count > total - *ppos)
		count = total - *ppos;

	if (mutex_lock_interruptible(&snap_lock))
		return -ERESTARTSYS;

	cnt = READ_ONCE(dbr_frame_count);
	file->private_data = (void *)(uintptr_t)cnt;
	memcpy(snap_buf, &cnt, 4);
	memcpy(snap_buf + 4, dbr_frame_buf, DBR_FRAME_LEN);

	if (copy_to_user(ubuf, snap_buf + *ppos, count))
		ret = -EFAULT;
	else {
		*ppos += count;
		ret = count;
	}

	mutex_unlock(&snap_lock);
	return ret;
}

static const struct proc_ops pen_cmd_ops = {
	.proc_write = pen_cmd_write,
};

static const struct proc_ops pen_frame_ops = {
	.proc_open = pen_frame_open,
	.proc_read = pen_frame_read,
	.proc_poll = pen_frame_poll,
};

static int find_ilitek_input_cb(struct device *dev, void *data)
{
	struct input_dev **out = data;
	struct input_dev *idev;

	if (!dev->class || !dev->class->name)
		return 0;
	if (strcmp(dev->class->name, "input") != 0)
		return 0;
	if (strncmp(dev_name(dev), "input", 5) != 0)
		return 0;

	idev = to_input_dev(dev);
	if (idev && idev->name && strcmp(idev->name, "ILITEK_TDDI") == 0) {
		*out = idev;
		return 1;
	}
	return 0;
}

static int __init dbr_pen_probe_init(void)
{
	struct device_node *np;
	int ret;

	atomic_set(&module_exiting, 0);
	irq_is_masked = false;
	panel_sleeping = false;
	panel_follower_added = false;
	INIT_WORK(&auto_reload_work, auto_reload_fn);
	INIT_DELAYED_WORK(&panel_resume_work, panel_resume_fn);

	fix_fbuf = kmalloc(DBR_FRAME_LEN, GFP_KERNEL);
	snap_buf = kmalloc(4 + DBR_FRAME_LEN, GFP_KERNEL);
	if (!fix_fbuf || !snap_buf) {
		kfree(fix_fbuf);
		kfree(snap_buf);
		return -ENOMEM;
	}

	proc_cmd = proc_create("dbr_pen_cmd", 0200, NULL, &pen_cmd_ops);
	proc_frame = proc_create("dbr_pen_frame", 0444, NULL, &pen_frame_ops);
	if (!proc_cmd || !proc_frame) {
		if (proc_cmd)
			proc_remove(proc_cmd);
		if (proc_frame)
			proc_remove(proc_frame);
		kfree(fix_fbuf);
		kfree(snap_buf);
		return -ENOMEM;
	}

	np = of_find_compatible_node(NULL, NULL, "tchip,ilitek");
	if (np) {
		fix_irq = of_irq_get(np, 0);
		of_node_put(np);
	}

	ilitek_spi_dev = bus_find_device_by_name(&spi_bus_type, NULL, "spi14.0");
	if (ilitek_spi_dev)
		device_for_each_child(ilitek_spi_dev, &fix_idev, find_ilitek_input_cb);

	if (fix_irq > 0 && fix_idev) {
		free_irq(fix_irq, NULL);
		release_all_slots_locked();

		ret = request_threaded_irq(fix_irq, dbr_fix_irq_top,
					   dbr_fix_irq_bottom,
					   IRQF_TRIGGER_FALLING | IRQF_ONESHOT,
					   "ilitek_dbr_fix", &fix_dev_id);
		if (ret == 0) {
			fix_irq_owned = 1;
			pr_info("dbr_pen_probe: took over ILITEK IRQ %d (idev=%s, v5 panel-follower active)\n",
				fix_irq, fix_idev->name);
		} else {
			pr_err("dbr_pen_probe: failed to claim IRQ %d (ret=%d)\n",
			       fix_irq, ret);
		}
	} else {
		pr_warn("dbr_pen_probe: IRQ=%d idev=%p (running in probe-only mode)\n",
			fix_irq, fix_idev);
	}

	if (ilitek_spi_dev && drm_is_panel_follower(ilitek_spi_dev)) {
		panel_follower.funcs = &dbr_panel_follower_funcs;
		ret = drm_panel_add_follower(ilitek_spi_dev, &panel_follower);
		if (ret == 0) {
			panel_follower_added = true;
			pr_info("dbr_pen_probe: registered drm_panel_follower on spi14.0\n");
		} else {
			pr_warn("dbr_pen_probe: drm_panel_add_follower failed (ret=%d)\n",
				ret);
		}
	} else {
		pr_warn("dbr_pen_probe: spi14.0 is not a drm_panel_follower\n");
	}

	pr_info("dbr_pen_probe: loaded v5 (frame_count=%d)\n", dbr_frame_count);
	return 0;
}

static void __exit dbr_pen_probe_exit(void)
{
	atomic_set(&module_exiting, 1);
	smp_mb();

	proc_remove(proc_cmd);
	proc_remove(proc_frame);

	if (panel_follower_added) {
		drm_panel_remove_follower(&panel_follower);
		panel_follower_added = false;
	}

	cancel_delayed_work_sync(&panel_resume_work);
	cancel_work_sync(&auto_reload_work);

	if (fix_irq_owned) {
		synchronize_irq(fix_irq);
		free_irq(fix_irq, &fix_dev_id);
		fix_irq_owned = 0;
		irq_is_masked = false;
		mutex_lock(&fix_lock);
		release_all_slots_locked();
		mutex_unlock(&fix_lock);
	}

	if (ilitek_spi_dev) {
		put_device(ilitek_spi_dev);
		ilitek_spi_dev = NULL;
	}

	wake_up_interruptible_all(&frame_wq);
	kfree(fix_fbuf);
	kfree(snap_buf);
	pr_info("dbr_pen_probe: unloaded\n");
}

module_init(dbr_pen_probe_init);
module_exit(dbr_pen_probe_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("DBR-W10 ILITEK stylus probe & touch-stability fix (v5 drm_panel_follower)");
