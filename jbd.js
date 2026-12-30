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

  const mv = x => (x / 1000).toFixed(3) + ' В', cv = x => (x / 100).toFixed(2) + ' В', t = x => ((x - 2731) / 10).toFixed(1) + ' °C';
  const PARAMS = [
    ['Ячейка', [[0x24, 'Стоп заряда выше', mv], [0x25, 'Снова заряжать ниже', mv], [0x26, 'Стоп разряда ниже', mv], [0x27, 'Снова разряжать выше', mv]]],
    ['Вся батарея', [[0x20, 'Стоп заряда выше', cv], [0x21, 'Снова заряжать ниже', cv], [0x22, 'Стоп разряда ниже', cv], [0x23, 'Снова разряжать выше', cv]]],
    ['Ток', [[0x28, 'Предел заряда', 'A'], [0x29, 'Предел разряда', 'A']]],
    ['Температура', [[0x18, 'Стоп заряда выше', t], [0x1a, 'Стоп заряда ниже', t], [0x1c, 'Стоп разряда выше', t], [0x1e, 'Стоп разряда ниже', t]]],
    ['Балансировка', [[0x2a, 'Начинать с', mv], [0x2b, 'При разнице от', x => x + ' мВ']]],
    ['Ёмкость и ячейки', [[0x10, 'Паспортная ёмкость', 'Ah'], [0x11, 'Ёмкость за цикл', 'Ah'], [0x2f, 'Ячеек', String]]],
  ];

  class Bms {
    constructor(write, log = () => {}) { this.write = write; this.log = log; this.buf = []; this.wait = null; this.chain = Promise.resolve(); }
    feed(bytes) {
      const d = [...bytes]; this.log('<', hex(d));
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
        this.buf = []; this.log('>', hex(bytes));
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
    poll() { return this.lock(async () => { const b = parseBasic(await this.read(3)); b.cells = parseCells(await this.read(4)); return b; }); }
    model() { return this.lock(async () => String.fromCharCode(...(await this.read(5)).filter(c => c > 31 && c < 127))); }

    // Только чтение: вход в сервисный режим и выход БЕЗ сохранения (00 00)
    params(password) {
      return this.lock(async () => {
        const enter = () => this.writeReg(0x00, [0x56, 0x78]);
        try { await enter(); } catch (e) {
          if (e.timeout || !password) throw e;
          await this.writeReg(0x06, [6, ...ascii(password)]); await enter();
        }
        const raw = {};
        try {
          for (const reg of [0x2d, ...PARAMS.flatMap(g => g[1].map(p => p[0]))]) {
            try { const d = await this.read(reg); if (d.length >= 2) raw[reg] = u16(d, 0); } catch (e) { if (!e.timeout && !e.status) throw e; }
          }
        } finally { await this.writeReg(0x01, [0, 0]).catch(() => {}); }
        return raw;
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
  function formatParams(raw) {
    const vals = PARAMS.flatMap(g => g[1]).map(p => raw[p[0]]).filter(x => x !== undefined);
    if (!vals.length || vals.every(x => !x)) return null; // нули не показываем как настройки
    const k = raw[0x2d] >> 12 & 1 ? 0.1 : 0.01;
    return PARAMS.map(([g, ps]) => [g, ps.filter(p => raw[p[0]] !== undefined).map(([r, name, f]) => {
      const x = raw[r]; if (!x) return [name, '—'];
      return [name, f === 'A' ? (Math.abs((x << 16) >> 16) * k).toFixed(0) + ' А' : f === 'Ah' ? (x * k).toFixed(0) + ' А·ч' : f(x)];
    })]).filter(g => g[1].length);
  }
  const parseMac = s => { const h = (s || '').replace(/[^0-9a-f]/gi, ''); return h.length === 12 ? h.match(/../g).map(x => parseInt(x, 16)) : null; };
  const api = { Bms, frame, authFrame, scramble, parseBasic, parseCells, mosValue, formatParams, parseMac, ascii, APP_KEY2, hex };
  if (typeof module !== 'undefined') module.exports = api; else root.JBD = api;
})(this);
