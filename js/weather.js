/* 現實天氣：用 Open-Meteo（免費、不用金鑰）查玩家選的城市現在的天氣，讓 3D 世界跟著變陰天、起霧、下雨、打雷、下雪。
   - 設定存在存檔的 settings：weather（'real' 跟著現實天氣／'clear' 永遠晴天）、city（城市代號，或 'here' 用我的位置）、
     place（用我的位置時的經緯度，只留到小數點後一位，大約 10 公里）
   - 查到的天氣暫存在 localStorage（和存檔分開），15 分鐘內重新整理不會再查一次；開著遊戲時每 15 分鐘更新
   - 查不到（離線、被擋）就維持晴天，不影響遊戲
   畫面效果在 js/world.js 的 setWeather。 */
(function () {
  'use strict';
  const G = window.G;
  const { el } = G.util;
  const store = G.store;
  const CACHE_KEY = 'ai-islands-weather-v1';
  const API = 'https://api.open-meteo.com/v1/forecast';
  const MAX_AGE = 15 * 60 * 1000;                     // Open-Meteo 的「現在天氣」每 15 分鐘更新一次
  const CITIES = [                                    // [代號, 名稱, 緯度, 經度]（縣市政府附近）
    ['taipei', '台北', 25.04, 121.56], ['newtaipei', '新北', 25.01, 121.46], ['keelung', '基隆', 25.13, 121.74],
    ['taoyuan', '桃園', 24.99, 121.30], ['hsinchu', '新竹', 24.80, 120.97], ['miaoli', '苗栗', 24.56, 120.82],
    ['taichung', '台中', 24.15, 120.67], ['changhua', '彰化', 24.08, 120.54], ['nantou', '南投', 23.91, 120.68],
    ['yunlin', '雲林', 23.71, 120.54], ['chiayi', '嘉義', 23.48, 120.45], ['tainan', '台南', 23.00, 120.23],
    ['kaohsiung', '高雄', 22.63, 120.30], ['pingtung', '屏東', 22.67, 120.49], ['yilan', '宜蘭', 24.76, 121.75],
    ['hualien', '花蓮', 23.98, 121.60], ['taitung', '台東', 22.76, 121.15], ['penghu', '澎湖', 23.57, 119.57],
    ['kinmen', '金門', 24.44, 118.32], ['matsu', '馬祖', 26.16, 119.95],
  ];
  const CLEAR = { cloud: 0.25, rain: 0, snow: 0, fog: 0, storm: 0, wind: 0.2 };   // 「永遠晴天」和查不到時的樣子

  /** WMO 天氣代碼 → 名稱、圖示、畫面效果 */
  function codeInfo(code) {
    const c = Number(code);
    const f = (label, icon, fx) => ({ label, icon, fx: Object.assign({ cloud: 0.9, rain: 0, snow: 0, fog: 0, storm: 0 }, fx) });
    if (c === 0) return f('晴', '☀️', { cloud: 0.1 });
    if (c === 1) return f('晴時多雲', '🌤️', { cloud: 0.35 });
    if (c === 2) return f('多雲', '⛅', { cloud: 0.6 });
    if (c === 3) return f('陰', '☁️', { cloud: 1 });
    if (c === 45 || c === 48) return f('霧', '🌫️', { cloud: 0.8, fog: 1 });
    if (c === 51 || c === 53 || c === 55) return f('毛毛雨', '🌦️', { rain: { 51: 0.2, 53: 0.3, 55: 0.4 }[c] });
    if (c === 56 || c === 57) return f('凍雨', '🌧️', { rain: 0.35 });
    if (c === 61 || c === 63 || c === 65) return f({ 61: '小雨', 63: '中雨', 65: '大雨' }[c], '🌧️', { cloud: 1, rain: { 61: 0.45, 63: 0.7, 65: 1 }[c] });
    if (c === 66 || c === 67) return f('凍雨', '🌧️', { cloud: 1, rain: c === 66 ? 0.5 : 0.8 });
    if (c === 71 || c === 73 || c === 75) return f({ 71: '小雪', 73: '中雪', 75: '大雪' }[c], '🌨️', { cloud: 1, snow: { 71: 0.4, 73: 0.7, 75: 1 }[c] });
    if (c === 77) return f('霰', '🌨️', { snow: 0.3 });
    if (c === 80 || c === 81 || c === 82) return f(c === 82 ? '大陣雨' : '陣雨', '🌦️', { rain: { 80: 0.5, 81: 0.75, 82: 1 }[c] });
    if (c === 85 || c === 86) return f('陣雪', '🌨️', { cloud: 1, snow: c === 85 ? 0.5 : 0.9 });
    if (c >= 95) return f(c === 95 ? '雷雨' : '雷雨（冰雹）', '⛈️', { cloud: 1, rain: c === 95 ? 0.85 : 1, storm: 1 });
    return f('多雲', '⛅', { cloud: 0.6 });
  }

  let cur = null;      // { label, icon, temp, place, t, fx }
  let err = '';
  let busy = null;     // 查詢中的 Promise（同時只查一次）

  function place() {
    const st = store.state.settings;
    if (st.city === 'here' && st.place && isFinite(st.place.lat) && isFinite(st.place.lon)) return { name: '我的位置', lat: st.place.lat, lon: st.place.lon };
    const c = CITIES.find((x) => x[0] === st.city) || CITIES[0];
    return { name: c[1], lat: c[2], lon: c[3] };
  }
  const hhmm = (t) => { const d = new Date(t); return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); };

  /** 查現在的天氣；force 為 true 時不用暫存 */
  function refresh(force) {
    const st = store.state.settings;
    if (st.weather !== 'real') { apply(); return Promise.resolve(); }
    const p = place();
    const key = p.lat.toFixed(2) + ',' + p.lon.toFixed(2);
    let cache = null;
    try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { cache = null; }
    if (!force && cache && cache.k === key && Date.now() - cache.t < MAX_AGE) { setFrom(cache.d, p, cache.t); return Promise.resolve(); }
    if (busy) return busy;
    const url = API + '?latitude=' + p.lat.toFixed(2) + '&longitude=' + p.lon.toFixed(2) +
      '&current=temperature_2m,weather_code,cloud_cover,precipitation,wind_speed_10m&timezone=auto';
    busy = fetch(url)
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((j) => {
        if (!j || !j.current || j.current.weather_code == null) throw new Error('回應格式不對');
        const t = Date.now();
        try { localStorage.setItem(CACHE_KEY, JSON.stringify({ k: key, t, d: j.current })); } catch (e) { /* 存不了就算了 */ }
        err = '';
        setFrom(j.current, p, t);
      })
      .catch((e) => { err = '查不到天氣（' + (e.message || '網路問題') + '），先用晴天。'; cur = null; apply(); })
      .finally(() => { busy = null; });
    return busy;
  }
  function setFrom(c, p, t) {
    const info = codeInfo(c.weather_code);
    const fx = Object.assign({}, info.fx);
    const wet = fx.rain || fx.snow || fx.fog;
    if (typeof c.cloud_cover === 'number' && !wet) fx.cloud = Math.max(fx.cloud * 0.5, Math.min(1, c.cloud_cover / 100));   // 代碼只分四級，雲量用實際的百分比微調
    if (!wet && c.precipitation > 0.1) fx.rain = Math.min(0.5, 0.15 + c.precipitation * 0.1);                            // 代碼還沒寫下雨、但已經有雨量：下一點毛毛雨
    fx.wind = Math.min(1, (Number(c.wind_speed_10m) || 0) / 45);                                                         // 每小時 45 公里以上算強風
    cur = { label: info.label, icon: info.icon, temp: Number(c.temperature_2m), place: p.name, t, fx };
    apply();
  }
  function apply() {
    const real = store.state.settings.weather === 'real';
    if (G.world && G.world.setWeather) G.world.setWeather(real && cur ? cur.fx : CLEAR);
    paintHud();
  }
  function summary() {
    if (!cur) return '';
    return cur.icon + ' ' + cur.place + ' ' + cur.label + (isFinite(cur.temp) ? ' ' + Math.round(cur.temp) + '°C' : '');
  }
  function paintHud() {
    const b = document.getElementById('hud-wx');
    if (!b) return;
    const show = store.state.settings.weather === 'real' && !!cur;
    b.hidden = !show;
    if (!show) return;
    b.textContent = cur.icon + ' ' + (isFinite(cur.temp) ? Math.round(cur.temp) + '° ' : '') + cur.label;
    b.title = cur.place + '現在的天氣（' + hhmm(cur.t) + ' 更新）。點一下可以換城市';
    b.setAttribute('aria-label', '現在天氣：' + summary() + '。點一下到設定換城市');
  }

  /** 用瀏覽器的定位找最近的位置（瀏覽器會先問玩家允不允許）；done(錯誤訊息或空字串) */
  function useMyLocation(done) {
    if (!navigator.geolocation) { done('這個瀏覽器不能取得位置，請直接選城市。'); return; }
    navigator.geolocation.getCurrentPosition((pos) => {
      const st = store.state.settings;
      st.place = { lat: Math.round(pos.coords.latitude * 10) / 10, lon: Math.round(pos.coords.longitude * 10) / 10 };   // 只留一位小數，大約 10 公里
      st.city = 'here';
      store.save();
      refresh(true).then(() => done(''));
    }, (e) => done(e && e.code === 1 ? '沒有允許使用位置，請直接選城市。' : '取得位置失敗，請直接選城市。'), { maximumAge: 3600000, timeout: 15000 });
  }

  /** 設定視窗裡「天氣」那一段（跟著現實天氣時才顯示）；rerender 用來重畫設定視窗 */
  function settingsBlock(rerender) {
    const st = store.state.settings;
    const opts = CITIES.map(([id, name]) => el('option', { value: id, text: name }));
    if (st.place) opts.push(el('option', { value: 'here', text: '📍 我的位置' }));
    const sel = el('select', { class: 'wx-city', 'aria-label': '查哪個城市的天氣' }, opts);
    sel.value = st.city === 'here' && !st.place ? 'taipei' : (st.city || 'taipei');
    const status = el('p', { class: 'hint wx-status', text: cur ? '現在：' + summary() + '（' + hhmm(cur.t) + ' 更新）' : err || '查詢中…' });
    sel.addEventListener('change', () => { st.city = sel.value; store.save(); status.textContent = '查詢中…'; refresh(false).then(rerender); });
    const here = el('button', { class: 'btn', type: 'button', text: '📍 用我的位置', onclick: () => {
      status.textContent = '取得位置中…（瀏覽器會問你是否允許）';
      useMyLocation((e) => { if (e) status.textContent = e; else rerender(); });
    } });
    return el('div', { class: 'wx-set' }, [
      el('div', { class: 'setrow' }, [sel, here]),
      status,
      el('p', { class: 'hint', text: '天氣資料來自 Open-Meteo.com，每 15 分鐘更新。查天氣時會把城市的經緯度送給 Open-Meteo；「用我的位置」只送到小數點後一位（大約 10 公里），也只存在你的存檔裡。' }),
    ]);
  }

  function init() {
    const b = document.getElementById('hud-wx');
    if (b && G.ui && G.ui.openSettings) b.addEventListener('click', () => G.ui.openSettings());
    apply();
    refresh(false);
    setInterval(() => { if (!document.hidden) refresh(false); }, 5 * 60 * 1000);          // 暫存超過 15 分鐘才會真的再查
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
  }

  G.weather = {
    init, refresh, apply, useMyLocation, settingsBlock, codeInfo, CITIES,
    get current() { return cur; },
    get error() { return err; },
    /** 測試用：直接套用某個天氣代碼的畫面（不改設定、不查網路）；之後呼叫 apply() 就回到現實天氣 */
    preview(code) { const i = codeInfo(code); if (G.world && G.world.setWeather) G.world.setWeather(Object.assign({ wind: 0.3 }, i.fx), true); return i.label; },
  };
})();
