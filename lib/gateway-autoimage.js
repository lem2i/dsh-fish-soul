// 本地定制：出站图片/视频调试日志与 QQ 群「适当主动配图」额度（混入 ChatGateway.prototype）。
import { appendFileSync } from 'node:fs';
import { getKv, setKv } from './db.js';
import { autoImageConfig } from './gateway-util.js';

export const autoImageMethods = {
	/** 出站图片调试日志（设置 FISH_SOUL_IMG_DEBUG_LOG 后才落盘，方便排查）。 */
	imgDebug(line) {
		const file = String(process.env.FISH_SOUL_IMG_DEBUG_LOG ?? '').trim();
		if (file === '') return;
		try { appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`); } catch { /* 调试日志写不进去不影响发图 */ }
	},

	/** 群里「适当主动配图」——冷却 + 每日上限（状态存 kv 跨重启）。 */
	autoImageCfg() {
		return autoImageConfig(this.getConfig?.()?.qq?.autoImage);
	},
	autoImageDay(now = Date.now()) {
		const d = new Date(now + 8 * 3600_000);
		return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
	},
	autoImageQuota(now = Date.now()) {
		const cfg = this.autoImageCfg();
		if (!cfg.enabled) return { ok: false, reason: 'disabled', cfg };
		const st = getKv(this.db, 'qq.autoImage.state', {}) ?? {};
		const day = this.autoImageDay(now);
		const used = st.day === day ? Number(st.count) || 0 : 0;
		const lastAt = Number(st.lastAt) || 0;
		if (lastAt > 0 && now - lastAt < cfg.cooldownMinutes * 60_000) {
			return { ok: false, reason: 'cooldown', waitMin: Math.max(1, Math.ceil((cfg.cooldownMinutes * 60_000 - (now - lastAt)) / 60_000)), used, max: cfg.maxPerDay, cfg };
		}
		if (used >= cfg.maxPerDay) return { ok: false, reason: 'daily', used, max: cfg.maxPerDay, cfg };
		return { ok: true, used, left: cfg.maxPerDay - used, max: cfg.maxPerDay, cfg };
	},
	autoImageConsume(now = Date.now()) {
		const day = this.autoImageDay(now);
		const st = getKv(this.db, 'qq.autoImage.state', {}) ?? {};
		const used = st.day === day ? Number(st.count) || 0 : 0;
		setKv(this.db, 'qq.autoImage.state', { day, count: used + 1, lastAt: now });
	}
};
