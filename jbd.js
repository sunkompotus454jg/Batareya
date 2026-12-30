// Протокол JBD BMS поверх BLE. Кадры и вход по паролю сверены с записями из открытого проекта
// syssi/esphome-jbd-bms (Apache-2.0), карта регистров: FurTrader/OverkillSolarBMS.
(function (root) {
  const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join(' ');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const u16 = (d, i) => (d[i] << 8) | d[i + 1];
  const s16 = (d, i) => (u16(d, i) << 16) >> 16;
  const ascii = s => [...s].map(c => c.charCodeAt(0));

  function frame(op, reg, data = []) {
    const body = [reg, data.length, ...data];
    const crc = (0x10000 - body.reduce((a, b) => a + b, 0)) & 0xffff;
    return Uint8Array.from([0xdd, op, ...body, crc >> 8, crc & 255, 0x77]);
  }
  function authFrame(cmd, data = []) {
    const body = [cmd, data.length, ...data];
    return Uint8Array.from([0xff, 0xaa, ...body, body.reduce((a, b) => a + b, 0) & 255]);
  }
  const scramble = (bytes, mac, rnd) => bytes.map((b, i) => (((i < 6 ? mac[i] : 0) ^ b) + rnd) & 255);
  // Постоянный ключ, который приложение JBD отправляет после верного пароля пользователя
  const APP_KEY2 = [0x4a, 0x42, 0x44, 0x62, 0x74, 0x70, 0x77, 0x64, 0x21, 0x40, 0x23, 0x32, 0x30, 0x32, 0x33];

  const PROTECT = ['Перезаряд ячейки', 'Переразряд ячейки', 'Высокое напряжение батареи', 'Низкое напряжение батареи',
    'Перегрев при заряде', 'Холод при заряде', 'Перегрев при разряде', 'Холод при разряде', 'Перегрузка по току заряда',
    'Перегрузка по току разряда', 'Короткое замыкание', 'Ошибка измерительной микросхемы', 'Ключи отключены вручную', 'Таймаут заряда'];

  function parseBasic(d) {
    if (d.length < 23) throw new Error('Слишком короткий ответ платы');
    const k = d[20] & 0x80 ? 0.1 : 0.01, n = d[22], temps = [];
    for (let i = 0; i < n && 24 + i * 2 < d.length; i++) temps.push((u16(d, 23 + i * 2) - 2731) / 10);
    const v = u16(d, 0) / 100, a = s16(d, 2) * k, err = u16(d, 16), bal = [];
    const mask = u16(d, 12) + u16(d, 14) * 65536;
    for (let i = 0; i < Math.min(d[21], 32); i++) if (Math.floor(mask / 2 ** i) % 2) bal.push(i);
    return { v, a, w: v * a, remain: u16(d, 4) * k, full: u16(d, 6) * k, cycles: u16(d, 8), bal, err,
      errors: PROTECT.filter((_, i) => err >> i & 1), ver: (d[18] >> 4) + '.' + (d[18] & 15).toString(16),
      soc: d[19], chg: !!(d[20] & 1), dsg: !!(d[20] & 2), count: d[21], temps };
  }
  const parseCells = d => { const r = []; for (let i = 0; i + 1 < d.length; i += 2) r.push(u16(d, i) / 1000); return r; };

  // Какие биты «выключить» записать. Ключ, который выключила сама защита, вручную не блокируем.
  function mosValue(b, which, on) {
    const locked = b.err >> 12 & 1;
    let offC = locked && !b.chg, offD = locked && !b.dsg;
    if (which === 'chg') offC = !on; else offD = !on;
    return (offC ? 1 : 0) | (offD ? 2 : 0);
  }

  // Настраиваемые регистры. min/max: безопасные рамки для LiFePO4; pack: рамки умножаются на число ячеек
  const V = { unit: 'В', step: 0.001, dec: x => x / 1000, enc: v => Math.round(v * 1000), d: 3 };
  const PV = { unit: 'В', step: 0.01, dec: x => x / 100, enc: v => Math.round(v * 100), d: 2, pack: true };
  const T = { unit: '°C', step: 1, dec: x => (x - 2731) / 10, enc: v => Math.round(v * 10) + 2731, d: 1 };
  const A = { unit: 'А', step: 1, dec: (x, k) => Math.abs((x << 16) >> 16) * k, enc: (v, k) => Math.round(v / k), d: 0, noRaise: true, min: 1 };
  const Q = { unit: 'А·ч', step: 1, dec: (x, k) => x * k, enc: (v, k) => Math.round(v / k), d: 0, min: 5, max: 6000 };
  const f = (r, id, name, base, o = {}) => ({ r, id, name, ...base, ...o });
  const GROUPS = [
    ['Ячейка', [f(0x24, 'covp', 'Стоп заряда выше', V, { min: 3.4, max: 3.65 }), f(0x25, 'covpR', 'Снова заряжать ниже', V, { min: 3.3, max: 3.6 }), f(0x26, 'cuvp', 'Стоп разряда ниже', V, { min: 2.5, max: 3.2 }), f(0x27, 'cuvpR', 'Снова разряжать выше', V, { min: 2.6, max: 3.3 })]],
    ['Вся батарея', [f(0x20, 'povp', 'Стоп заряда выше', PV, { min: 3.4, max: 3.65 }), f(0x21, 'povpR', 'Снова заряжать ниже', PV, { min: 3.3, max: 3.6 }), f(0x22, 'puvp', 'Стоп разряда ниже', PV, { min: 2.5, max: 3.2 }), f(0x23, 'puvpR', 'Снова разряжать выше', PV, { min: 2.6, max: 3.3 })]],
    ['Ток', [f(0x28, 'coc', 'Предел заряда', A), f(0x29, 'doc', 'Предел разряда', A, { enc: (v, k) => (0x10000 - Math.round(v / k)) & 0xffff })]],
    ['Температура заряда', [f(0x18, 'cot', 'Стоп выше', T, { min: 30, max: 55 }), f(0x19, 'cotR', 'Снова ниже', T, { min: 25, max: 50 }), f(0x1a, 'cut', 'Стоп ниже', T, { min: 0, max: 15 }), f(0x1b, 'cutR', 'Снова выше', T, { min: 1, max: 20 })]],
    ['Температура разряда', [f(0x1c, 'dot', 'Стоп выше', T, { min: 40, max: 65 }), f(0x1d, 'dotR', 'Снова ниже', T, { min: 35, max: 60 }), f(0x1e, 'dut', 'Стоп ниже', T, { min: -20, max: 10 }), f(0x1f, 'dutR', 'Снова выше', T, { min: -18, max: 15 })]],
    ['Балансировка', [f(0x2a, 'bal', 'Начинать с', V, { min: 3.3, max: 3.55 }), f(0x2b, 'balD', 'При разнице от', { unit: 'мВ', step: 1, dec: x => x, enc: v => Math.round(v), d: 0, min: 5, max: 50 })]],
    ['Ёмкость', [f(0x10, 'cap', 'Паспортная', Q), f(0x11, 'cyc', 'За один цикл', Q)]],
  ];
  const FIELDS = GROUPS.flatMap(g => g[1]);
  const FUNC = 0x2d, COUNT = 0x2f;
  const FLAGS = [[2, 'Балансировка включена'], [3, 'Балансировать и во время заряда']];
  const scale = raw => raw[FUNC] >> 12 & 1 ? 0.1 : 0.01;
  // Пары «сработать / отпустить»: первое число должно быть больше второго
  const ORDER = [['covp', 'covpR'], ['cuvpR', 'cuvp'], ['povp', 'povpR'], ['puvpR', 'puvp'], ['cot', 'cotR'], ['cutR', 'cut'], ['dot', 'dotR'], ['dutR', 'dut'], ['covp', 'bal'], ['covpR', 'cuvpR'], ['povpR', 'puvpR'], ['cotR', 'cutR'], ['dotR', 'dutR']];

  // Похожи ли прочитанные числа на настоящую карту регистров этой батареи
  function plausible(raw, count) {
    return raw[FUNC] !== undefined && raw[COUNT] === count && raw[0x24] >= 3300 && raw[0x24] <= 4500 && raw[0x26] >= 1500 && raw[0x26] <= 3300;
  }
  const empty = raw => !FIELDS.some(x => raw[x.r]);
  function values(raw) { const k = scale(raw), o = {}; for (const x of FIELDS) if (raw[x.r]) o[x.id] = +x.dec(raw[x.r], k).toFixed(x.d); return o; }

  // vals: числа из формы. Возвращает изменения (сырые) и ошибки по полям
  function plan(raw, orig, vals, func, count) {
    const k = scale(raw), errors = {}, changes = {}, now = {};
    for (const x of FIELDS) {
      if (!raw[x.r]) continue;
      const old = +x.dec(raw[x.r], k).toFixed(x.d), v = vals[x.id];
      now[x.id] = v;
      if (v === old) continue;
      if (!Number.isFinite(v)) { errors[x.id] = 'Нужно число'; continue; }
      const first = orig[x.r] ? +x.dec(orig[x.r], scale(orig)).toFixed(x.d) : undefined;
      const m = x.pack ? count : 1, lo = +(x.min * m).toFixed(x.d), hi = x.noRaise ? first : +(x.max * m).toFixed(x.d);
      if (v !== first && (v < lo || !(v <= hi))) { errors[x.id] = x.noRaise ? `От ${lo} до ${hi} ${x.unit}: выше исходного нельзя` : `Допустимо от ${lo} до ${hi} ${x.unit}`; continue; }
      const e = v === first && scale(orig) === k ? orig[x.r] : x.enc(v, k);
      if (e < 0 || e > 0xffff || (x.noRaise && Math.round(v / k) > 32767)) { errors[x.id] = 'Плата не примет такое число'; continue; }
      if (e !== raw[x.r]) changes[x.r] = e;
    }
    const touched = id => FIELDS.some(x => x.id === id && changes[x.r] !== undefined);
    for (const [a, b] of ORDER) if ((touched(a) || touched(b)) && now[a] !== undefined && now[b] !== undefined && !(now[a] > now[b])) {
      const n = id => { const g = GROUPS.find(g => g[1].some(x => x.id === id)); return g[0].toLowerCase() + ', «' + g[1].find(x => x.id === id).name.toLowerCase() + '»'; };
      errors[touched(b) ? b : a] = `Должно быть: ${n(a)} больше, чем ${n(b)}`;
    }
    if (func !== undefined && func !== raw[FUNC]) changes[FUNC] = (raw[FUNC] & ~0b1100) | (func & 0b1100);
    return { errors, changes };
  }
  // Что сработает сразу после записи при текущем состоянии батареи
  function immediate(changes, raw, b) {
    const v = values({ ...raw, ...changes }), has = r => changes[r] !== undefined, out = [], mx = Math.max(...b.cells), mn = Math.min(...b.cells);
    const hot = Math.max(...b.temps), cold = Math.min(...b.temps);
    if ((has(0x26) && mn <= v.cuvp) || (has(0x22) && b.v <= v.puvp) || (has(0x29) && -b.a >= v.doc) || (b.temps.length && ((has(0x1c) && hot >= v.dot) || (has(0x1e) && cold <= v.dut)))) out.push('dsg');
    if ((has(0x24) && mx >= v.covp) || (has(0x20) && b.v >= v.povp) || (has(0x28) && b.a >= v.coc) || (b.temps.length && ((has(0x18) && hot >= v.cot) || (has(0x1a) && cold <= v.cut)))) out.push('chg');
    return out;
  }

  class Bms {
    constructor(write, log = () => {}) { this.write = write; this.log = log; this.buf = []; this.wait = null; this.chain = Promise.resolve(); }
    feed(bytes) {
      const d = [...bytes]; this.log('<', hex(d), this.quiet);
      if (!this.buf.length && d[0] === 0xff && d[1] === 0xaa) {
        const len = d[3], sum = d.slice(2, 4 + len).reduce((a, b) => a + b, 0) & 255;
        if (d.length >= 5 + len && sum === d[4 + len]) this._got('auth' + d[2], 0, d.slice(4, 4 + len));
        return;
      }
      if (!this.buf.length && d[0] !== 0xdd) return;
      this.buf.push(...d);
      while (this.buf.length >= 7) {
        const len = 7 + this.buf[3];
        if (this.buf.length < len) return;
        const f = this.buf.slice(0, len); this.buf = this.buf.slice(len);
        const crc = (0x10000 - f.slice(2, len - 3).reduce((a, b) => a + b, 0)) & 0xffff;
        if (f[len - 1] !== 0x77 || crc !== u16(f, len - 3)) { this.buf = []; return; }
        this._got('reg' + f[1], f[2], f.slice(4, len - 3));
        if (this.buf.length && this.buf[0] !== 0xdd) this.buf = [];
      }
    }
    _got(key, status, data) { if (this.wait && this.wait.key === key) { const w = this.wait; this.wait = null; clearTimeout(w.timer); w.ok({ status, data }); } }
    _send(key, bytes, ms) {
      return new Promise((ok, bad) => {
        this.buf = []; this.log('>', hex(bytes), this.quiet);
        const timer = setTimeout(() => { if (this.wait && this.wait.timer === timer) this.wait = null; bad(Object.assign(new Error('Плата не ответила'), { timeout: true })); }, ms);
        this.wait = { key, ok, timer };
        Promise.resolve(this.write(bytes)).catch(e => { clearTimeout(timer); this.wait = null; bad(e); });
      });
    }
    // Один обмен за раз: опрос, чтение настроек и команды не перемешиваются
    lock(fn) { const p = this.chain.then(fn, fn); this.chain = p.catch(() => {}); return p; }
    async read(reg, ms = 1500) {
      const r = await this._send('reg' + reg, frame(0xa5, reg), ms);
      if (r.status) throw Object.assign(new Error('Плата отклонила запрос'), { status: r.status });
      return r.data;
    }
    async writeReg(reg, data, ms = 1500) {
      const r = await this._send('reg' + reg, frame(0x5a, reg, data), ms);
      if (r.status) throw Object.assign(new Error('Плата отклонила команду'), { status: r.status });
    }
    async auth(cmd, data) { return (await this._send('auth' + cmd, authFrame(cmd, data), 2500)).data[0]; }

    // 'open' — пароля нет; 'password' — нужен пароль
    async probe() {
      for (let i = 0; i < 2; i++) { try { await this.read(3); return 'open'; } catch (e) { if (!e.timeout) throw e; } }
      let r; try { r = await this.auth(0x15, ascii('000000')); } catch (e) { if (e.timeout) throw new Error('Плата подключилась, но молчит. Закрой другие BMS-приложения и попробуй снова.'); throw e; }
      if (r === 0) return 'password';
      if (r === 2) return 'open';
      throw new Error('Модуль Bluetooth не принял приложение (код ' + r + ')');
    }
    async login(password, mac) {
      let rnd = await this.auth(0x17);
      if (await this.auth(0x18, scramble(ascii(password), mac, rnd)) !== 0) throw Object.assign(new Error('Пароль или MAC-адрес не подошёл'), { denied: true });
      rnd = await this.auth(0x17);
      if (await this.auth(0x1d, scramble(APP_KEY2, mac, rnd)) !== 0) throw new Error('Пароль верный, но модуль не открыл доступ');
      await this.read(3);
    }
    poll() { return this.lock(async () => { this.quiet = true; try { const b = parseBasic(await this.read(3)); b.cells = parseCells(await this.read(4)); return b; } finally { this.quiet = false; } }); }
    model() { return this.lock(async () => String.fromCharCode(...(await this.read(5)).filter(c => c > 31 && c < 127))); }

    // Сначала пробуем войти БЕЗ пароля — у большинства плат JBD пароля параметров нет.
    // Пароль шлём только если плата отказала, и повторяем вход.
    async _enter(password) {
      this.pwRejected = false;
      try { await this.writeReg(0x00, [0x56, 0x78]); return; }
      catch (e) {
        if (!e.status) throw e;
        if (!password) throw Object.assign(new Error('Плата закрыла настройки (код 0x' + e.status.toString(16) + ')'), { needPassword: true, code: e.status });
      }
      try { await this.writeReg(0x06, [6, ...ascii(password)]); } catch (e) { if (!e.status && !e.timeout) throw e; this.pwRejected = true; }
      try { await this.writeReg(0x00, [0x56, 0x78]); }
      catch (e) {
        if (e.status) throw Object.assign(new Error('Плата не приняла пароль (код 0x' + e.status.toString(16) + ')'), { needPassword: true, code: e.status });
        throw e;
      }
    }
    async _unlock(password, mac) {
      if (!mac) return 'no-mac';
      let r;
      try { r = await this.auth(0x15, ascii('000000')); } catch (e) { if (e.timeout) return 'no-auth'; throw e; }
      if (r === 2) return 'open';                 // у модуля нет пароля подключения
      if (r !== 0) throw new Error('Модуль не принял приложение (код ' + r + ')');
      let rnd = await this.auth(0x17);
      if (await this.auth(0x18, scramble(ascii(password), mac, rnd)) !== 0) throw Object.assign(new Error('Модуль не принял пароль подключения'), { denied: true });
      rnd = await this.auth(0x17);
      if (await this.auth(0x1d, scramble(APP_KEY2, mac, rnd)) !== 0) throw new Error('Пароль верный, но модуль не открыл доступ');
      return 'unlocked';
    }
    async _reg16(reg) { const d = await this.read(reg); if (d.length < 2) throw new Error('Неполный ответ платы'); return u16(d, 0); }
    // Чтение: выход из сервисного режима БЕЗ сохранения (00 00)
    params(password, mac) {
      return this.lock(async () => {
        if (mac) await this._unlock(password, mac).catch(e => { if (e.denied) throw e; });
        await this._enter(password);
        const raw = {};
        try {
          let miss = 0;
          for (const reg of [FUNC, COUNT, ...FIELDS.map(x => x.r)]) {
            if (miss >= 4 && miss === this._tried) break; // подряд ни одного ответа, дальше ждать незачем
            this._tried = miss + Object.keys(raw).length + 1;
            try { raw[reg] = await this._reg16(reg); } catch (e) { if (!e.timeout && !e.status) throw e; miss++; }
          }
        } finally { await this.writeReg(0x01, [0, 0]).catch(() => {}); }
        return raw;
      });
    }
    // Запись: сверяем старое, пишем, перечитываем, сохраняем (28 28), перечитываем ещё раз.
    // При сбое до сохранения возвращаем прежние значения и выходим без сохранения.
    saveParams(changes, before, password, mac) {
      const regs = Object.keys(changes).map(Number);
      return this.lock(async () => {
        if (mac) await this._unlock(password, mac).catch(e => { if (e.denied) throw e; });
        await this._enter(password);
        const done = [];
        try {
          for (const r of regs) if (await this._reg16(r) !== before[r]) throw new Error('Настройки в плате уже другие, прочитай их заново');
          for (const r of regs) {
            done.push(r); await this.writeReg(r, [changes[r] >> 8, changes[r] & 255]);
            if (await this._reg16(r) !== changes[r]) throw new Error('Плата не приняла новое значение');
          }
        } catch (e) {
          let back = true;
          for (const r of done) try { await this.writeReg(r, [before[r] >> 8, before[r] & 255]); if (await this._reg16(r) !== before[r]) back = false; } catch { back = false; }
          await this.writeReg(0x01, [0, 0]).catch(() => { back = false; });
          e.rolledBack = back; throw e;
        }
        try {
          await this.writeReg(0x01, [0x28, 0x28], 4000);
          await sleep(600);
          await this._enter(password);
          try { for (const r of regs) if (await this._reg16(r) !== changes[r]) throw new Error('После сохранения значение отличается'); }
          finally { await this.writeReg(0x01, [0, 0]).catch(() => {}); }
        } catch (e) { e.unsure = true; throw e; }
      });
    }
    setMos(which, on) {
      return this.lock(async () => {
        const now = parseBasic(await this.read(3));
        await this.writeReg(0xe1, [0, mosValue(now, which, on)]);
        await this.writeReg(0x01, [0, 0]).catch(() => {});
        await sleep(400);
        return parseBasic(await this.read(3));
      });
    }
  }
  const parseMac = s => { const h = (s || '').replace(/[^0-9a-f]/gi, ''); return h.length === 12 ? h.match(/../g).map(x => parseInt(x, 16)) : null; };
  const api = { Bms, frame, authFrame, scramble, parseBasic, parseCells, mosValue, GROUPS, FIELDS, FLAGS, FUNC, COUNT, plausible, empty, values, plan, immediate, scale, parseMac, ascii, APP_KEY2, hex };
  if (typeof module !== 'undefined') module.exports = api; else root.JBD = api;
})(this);
