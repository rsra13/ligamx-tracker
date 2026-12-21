/* Liga MX Tracker — datos en vivo de ESPN (API pública, sin clave).
   Partidos: scoreboard del día. Tabla/goleadores/equipos: se calculan
   agregando los partidos del torneo en curso (Apertura/Clausura). */
(function () {
  'use strict';

  var ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer/mex.1';
  var DEBUG = /[?&]debug=1/.test(location.search);

  var state = {
    tab: 'partidos',
    dayOffset: 0,
    leaderKind: 'goles',
    scoreboard: null,
    season: null,
    seasonPromise: null,
    teamInfo: {},
    refreshTimer: null,
    lastOk: {}
  };

  /* ---------------- utilidades ---------------- */
  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(v) {
    var n = parseFloat(v);
    return isFinite(n) ? n : 0;
  }

  var cache = {
    read: function (key) {
      try {
        var raw = localStorage.getItem('ligamx_' + key);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch (e) { return null; }
    },
    write: function (key, data) {
      try { localStorage.setItem('ligamx_' + key, JSON.stringify({ ts: Date.now(), data: data })); }
      catch (e) { /* almacenamiento lleno o bloqueado */ }
    }
  };

  function dbg() {
    if (!DEBUG) return;
    var el = $('debug');
    el.classList.remove('hidden');
    var args = Array.prototype.slice.call(arguments);
    el.textContent += args.map(function (a) {
      return typeof a === 'string' ? a : JSON.stringify(a, null, 1).slice(0, 3000);
    }).join(' ') + '\n';
  }

  function fetchJSON(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function loadWithCache(key, url) {
    return fetchJSON(url).then(function (data) {
      cache.write(key, data);
      state.lastOk[key] = Date.now();
      $('offlineBanner').classList.add('hidden');
      return { data: data, fresh: true };
    }).catch(function (err) {
      dbg('FAIL', url, String(err));
      var c = cache.read(key);
      if (c && c.data) {
        $('offlineBanner').classList.remove('hidden');
        return { data: c.data, fresh: false };
      }
      throw err;
    });
  }

  function fmtDate(d) {
    return d.toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function fmtTime(d) {
    return d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' });
  }
  function dateKey(d) {
    var m = '' + (d.getMonth() + 1), day = '' + d.getDate();
    return d.getFullYear() + (m.length < 2 ? '0' + m : m) + (day.length < 2 ? '0' + day : day);
  }
  function dayForOffset(off) {
    var d = new Date();
    d.setDate(d.getDate() + off);
    return d;
  }

  function teamLogo(t) {
    if (t && t.logos && t.logos[0] && t.logos[0].href) return t.logos[0].href;
    return '';
  }
  function logoImg(t) {
    var src = teamLogo(t);
    var name = esc((t && (t.shortDisplayName || t.displayName)) || '');
    if (src) return '<img src="' + esc(src) + '" alt="' + name + '" loading="lazy" onerror="this.style.display=\'none\'">';
    return '<span>' + esc(name.slice(0, 3).toUpperCase()) + '</span>';
  }
  function infoOf(teamId) {
    return state.teamInfo[teamId] || {};
  }
  function infoName(teamId) {
    var i = infoOf(teamId);
    return i.name || '';
  }

  function rememberTeams(competitors) {
    (competitors || []).forEach(function (c) {
      var t = c.team || {};
      if (t.id && !state.teamInfo[t.id]) {
        state.teamInfo[t.id] = {
          name: t.displayName || t.name,
          short: t.shortDisplayName || t.abbreviation,
          abbr: t.abbreviation,
          logo: teamLogo(t)
        };
      }
    });
  }

  /* ---------------- tabs ---------------- */
  var tabBtns = Array.prototype.slice.call(document.querySelectorAll('.tab'));
  tabBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-tab')); });
  });

  function switchTab(name) {
    state.tab = name;
    tabBtns.forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === name); });
    ['partidos', 'tabla', 'goleadores', 'equipos'].forEach(function (t) {
      $('tab-' + t).hidden = (t !== name);
    });
    loadCurrentTab();
  }

  function loadingHTML(msg) {
    return '<div class="loading"><div class="spinner"></div>' + esc(msg || 'Cargando…') + '</div>';
  }
  function errorHTML(msg) {
    return '<div class="empty">' + esc(msg) + '<br><br><button class="lead-btn" onclick="location.reload()">Reintentar</button></div>';
  }

  function setTourneyLabels(label) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-tourney]'), function (el) {
      el.textContent = label;
    });
  }

  /* ---------------- datos del torneo (agregado mensual) ---------------- */
  function tournamentMonths() {
    var now = new Date(), y = now.getFullYear(), m = now.getMonth();
    var first = m < 6 ? 0 : 6; // ene-jun = Clausura, jul-dic = Apertura
    var months = [], i, mm;
    for (i = first; i <= m; i++) {
      mm = i + 1;
      months.push(y + (mm < 10 ? '0' + mm : '' + mm));
    }
    return {
      label: (m < 6 ? 'Clausura ' : 'Apertura ') + y,
      months: months,
      current: months[months.length - 1]
    };
  }

  function sidesOf(ev) {
    var comp = (ev.competitions || [])[0] || {};
    var home = null, away = null;
    (comp.competitors || []).forEach(function (c) {
      if (c.homeAway === 'home') home = c;
      else if (c.homeAway === 'away') away = c;
    });
    return { comp: comp, home: home, away: away };
  }

  // La tabla y el goleo oficiales son de temporada regular (jornadas 1-17).
  function isRegular(ev) {
    var w = ev.week && ev.week.number;
    if (w != null) return w <= 17;
    var slug = (ev.season && ev.season.slug) || '';
    if (slug && !/apertura|clausura/i.test(slug)) return false; // liguilla u otro torneo
    return true;
  }

  // Un mes guardado solo es definitivo si TODOS sus partidos ya terminaron.
  // Si alguno seguía pendiente la última vez que se guardó, hay que refrescarlo:
  // antes los meses pasados se daban por cerrados y un partido jugado en el
  // cambio de mes (p. ej. América-Toluca, 1 nov) quedaba fuera para siempre.
  function monthSettled(c) {
    if (!c || !c.data || !c.data.events || !c.data.events.length) return false;
    return c.data.events.every(function (e) {
      return e.status && e.status.type && e.status.type.state === 'post';
    });
  }

  function computeSeason(events, label) {
    var table = {}, scorers = {}, clean = {};
    function rowFor(id) {
      if (!table[id]) table[id] = { id: id, pj: 0, g: 0, e: 0, p: 0, gf: 0, gc: 0, form: [] };
      return table[id];
    }
    events.forEach(function (ev) {
      if (!ev) return;
      var s = sidesOf(ev);
      if (!s.home || !s.away || !s.home.team || !s.away.team) return;
      // Sembrar todos los equipos del torneo, aunque aún no jueguen:
      // al arrancar el Clausura (antes de la Jornada 1) la tabla debe
      // mostrar a los 18 en cero, no salir vacía ni parcial.
      rowFor(s.home.team.id);
      rowFor(s.away.team.id);
      if (!ev.status || !ev.status.type || ev.status.type.state !== 'post') return;
      var hs = parseInt(s.home.score, 10), as = parseInt(s.away.score, 10);
      if (isNaN(hs) || isNaN(as)) return;
      if (!isRegular(ev)) return;
      var hid = s.home.team.id, aid = s.away.team.id;
      var H = rowFor(hid), A = rowFor(aid);
      if (H.pj >= 17 || A.pj >= 17) return; // ningún equipo juega más de 17 en fase regular
      H.pj++; A.pj++;
      H.gf += hs; H.gc += as; A.gf += as; A.gc += hs;
      if (hs > as) { H.g++; H.form.push('W'); A.p++; A.form.push('L'); }
      else if (hs < as) { A.g++; A.form.push('W'); H.p++; H.form.push('L'); }
      else { H.e++; A.e++; H.form.push('D'); A.form.push('D'); }

      (s.comp.details || []).forEach(function (d) {
        if (!d.scoringPlay) return;
        var txt = (d.type && d.type.text) || '';
        if (/own goal/i.test(txt)) return; // autogoles no cuentan al jugador
        var pl = (d.athletesInvolved || [])[0];
        if (!pl || !pl.displayName) return;
        var tid = (d.team && d.team.id) || '';
        var k = pl.displayName + '|' + tid;
        if (!scorers[k]) scorers[k] = { name: pl.displayName, teamId: tid, goals: 0 };
        scorers[k].goals++;
      });

      if (as === 0) clean[hid] = (clean[hid] || 0) + 1;
      if (hs === 0) clean[aid] = (clean[aid] || 0) + 1;
    });

    var rows = Object.keys(table).map(function (id) {
      var r = table[id];
      r.pts = r.g * 3 + r.e;
      r.dif = r.gf - r.gc;
      r.form = r.form.slice(-5);
      return r;
    });
    rows.sort(function (a, b) {
      return (b.pts - a.pts) || (b.dif - a.dif) || (b.gf - a.gf) || infoName(a.id).localeCompare(infoName(b.id));
    });
    rows.forEach(function (r, i) { r.pos = i + 1; });

    var scorerList = Object.keys(scorers).map(function (k) { return scorers[k]; })
      .sort(function (a, b) { return b.goals - a.goals; });
    var cleanList = Object.keys(clean).map(function (id) { return { teamId: id, n: clean[id] }; })
      .sort(function (a, b) { return b.n - a.n; });

    return { label: label, table: rows, scorers: scorerList, cleanSheets: cleanList };
  }

  function loadSeason(force) {
    if (state.season && !force) return Promise.resolve(state.season);
    if (state.seasonPromise && !force) return state.seasonPromise;
    var t = tournamentMonths();
    setTourneyLabels(t.label);
    dbg('Torneo:', t.label, 'meses:', t.months.join(','));
    var jobs = t.months.map(function (mm) {
      var key = 'month_' + mm;
      var c = cache.read(key);
      var age = c ? Date.now() - c.ts : Infinity;
      // Caché válido: mes ya cerrado (todos sus partidos terminaron) o
      // copia reciente (<10 min). Un mes con partidos pendientes SIEMPRE
      // se vuelve a pedir cuando la copia envejece, aunque ya haya pasado.
      if (c && c.data && c.data.events && (monthSettled(c) || age < 10 * 60 * 1000)) {
        dbg('Mes en caché:', mm, monthSettled(c) ? '(cerrado)' : '(reciente)');
        return Promise.resolve({ data: c.data, fresh: false });
      }
      return loadWithCache(key, ESPN + '/scoreboard?dates=' + mm);
    });
    var p = Promise.all(jobs).then(function (results) {
      var seen = {}, events = [];
      results.forEach(function (r) {
        (r.data.events || []).forEach(function (e) {
          if (e && e.id && !seen[e.id]) { seen[e.id] = 1; events.push(e); }
        });
      });
      events.forEach(function (e) {
        var s = sidesOf(e);
        var list = (s.comp.competitors || []).slice();
        [s.home, s.away].forEach(function (x) { if (x && list.indexOf(x) < 0) list.push(x); });
        rememberTeams(list);
      });
      events.sort(function (a, b) { return new Date(a.date) - new Date(b.date); });
      dbg('Eventos del torneo:', events.length,
          'con week:', events.filter(function(e){ return e.week && e.week.number != null; }).length);
      state.season = computeSeason(events, t.label);
      state.lastOk.season = Date.now();
      dbg('Equipos en tabla:', state.season.table.length,
          'goleadores:', state.season.scorers.length);
      return state.season;
    });
    state.seasonPromise = p;
    p.then(function () { if (state.seasonPromise === p) state.seasonPromise = null; },
           function () { if (state.seasonPromise === p) state.seasonPromise = null; });
    return p;
  }

  function ensureSeason(containerId, msg, force) {
    if (!state.season) $(containerId).innerHTML = loadingHTML(msg);
    return loadSeason(force).catch(function () {
      $(containerId).innerHTML = errorHTML('No se pudieron cargar los datos del torneo.');
      throw new Error('season failed');
    });
  }

  /* ---------------- PARTIDOS ---------------- */
  function loadScoreboard(force) {
    var d = dayForOffset(state.dayOffset);
    var key = 'sb_' + dateKey(d);
    if (state.scoreboard && state.scoreboard.key === key && !force) {
      renderMatches();
      return Promise.resolve();
    }
    // Siempre con fecha explícita: sin ?dates=, ESPN devuelve la última
    // jornada jugada y en el receso "Hoy" mostraba la final de hace días,
    // sin botón para saltar a los próximos partidos.
    var url = ESPN + '/scoreboard?dates=' + dateKey(d);
    $('matches').innerHTML = loadingHTML('Cargando partidos…');
    $('matches').classList.remove('single');
    $('matches').classList.remove('two');
    return loadWithCache(key, url).then(function (res) {
      state.scoreboard = { key: key, data: res.data };
      (res.data.events || []).forEach(function (e) {
        var s = sidesOf(e);
        rememberTeams([s.home, s.away].filter(Boolean));
      });
      renderMatches();
      updateHeader();
      scheduleRefresh();
    }).catch(function () {
      $('matches').innerHTML = errorHTML('No se pudieron cargar los partidos.');
    });
  }

  function parseEvent(e) {
    var s = sidesOf(e);
    var st = (e.status && e.status.type) || {};
    var clock = (e.status && e.status.displayClock) || (s.comp.status && s.comp.status.displayClock) || '';
    var goals = (s.comp.details || []).filter(function (x) { return x.scoringPlay; }).map(function (x) {
      return {
        teamId: x.team && x.team.id,
        minute: (x.clock && x.clock.displayValue) || '',
        scorer: ((x.athletesInvolved || [])[0] || {}).displayName || '',
        type: (x.type && x.type.text) || ''
      };
    });
    return {
      id: e.id, date: e.date, home: s.home || {}, away: s.away || {},
      state: st.state || 'pre', clock: clock,
      shortDetail: st.shortDetail || '', goals: goals
    };
  }

  function statusPill(p) {
    if (p.state === 'in') return '<span class="status-pill in"><span class="pulse"></span> ' + esc(p.clock || p.shortDetail || 'EN VIVO') + '</span>';
    if (p.state === 'post') return '<span class="status-pill post">Final</span>';
    var d = new Date(p.date);
    var sameDay = dateKey(d) === dateKey(new Date());
    return '<span class="status-pill pre">' + esc(sameDay ? fmtTime(d) : fmtDate(d) + ' ' + fmtTime(d)) + '</span>';
  }

  // Primer día con partidos después del día mostrado, como offset desde hoy.
  // En el receso (p. ej. del 14 dic al 8 ene) evita tocar "día siguiente"
  // una y otra vez para llegar a la próxima jornada.
  function nextMatchOffset(events, fromDate) {
    var fromKey = dateKey(fromDate), best = null;
    (events || []).forEach(function (e) {
      if (!e || !e.date) return;
      var d = new Date(e.date);
      if (isNaN(d) || dateKey(d) <= fromKey) return;
      if (!best || d < best) best = d;
    });
    if (!best) return null;
    var today = new Date();
    var a = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    var b = new Date(best.getFullYear(), best.getMonth(), best.getDate());
    return Math.round((b - a) / 86400000);
  }

  function goToNextMatchday(btn) {
    var from = dayForOffset(state.dayOffset);
    btn.disabled = true;
    btn.textContent = 'Buscando…';
    // El mes mostrado y los dos siguientes cubren recesos de hasta ~45 días.
    var jobs = [0, 1, 2].map(function (i) {
      var d = new Date(from.getFullYear(), from.getMonth() + i, 1);
      var mm = d.getMonth() + 1;
      var key = d.getFullYear() + (mm < 10 ? '0' + mm : '' + mm);
      return fetchJSON(ESPN + '/scoreboard?dates=' + key)
        .then(function (data) { return data.events || []; })
        .catch(function () { return []; });
    });
    Promise.all(jobs).then(function (lists) {
      var events = [];
      lists.forEach(function (l) { events = events.concat(l); });
      var off = nextMatchOffset(events, from);
      if (off == null) {
        btn.textContent = 'No hay partidos próximos en el calendario.';
        return;
      }
      state.dayOffset = off;
      loadScoreboard();
    });
  }

  function renderMatches() {
    var sb = state.scoreboard;
    $('dayLabel').textContent = state.dayOffset === 0 ? 'Hoy · ' + fmtDate(new Date()) : fmtDate(dayForOffset(state.dayOffset));
    $('todayBtn').classList.toggle('hidden', state.dayOffset === 0);

    var box = $('matches');
    if (!sb || !sb.data) { box.innerHTML = errorHTML('Sin datos.'); return; }
    var events = (sb.data.events || []).map(parseEvent);
    var rank = { in: 0, pre: 1, post: 2 };
    events.sort(function (a, b) {
      var r = rank[a.state] - rank[b.state];
      return r !== 0 ? r : new Date(a.date) - new Date(b.date);
    });

    if (!events.length) {
      box.classList.remove('single');
      box.classList.remove('two');
      box.innerHTML = '<div class="empty">No hay partidos de Liga MX este día.' +
        '<br><br><button id="nextMatchBtn" class="lead-btn">Ver próximos partidos ›</button></div>';
      var btn = $('nextMatchBtn');
      if (btn) btn.addEventListener('click', function () { goToNextMatchday(btn); });
      return;
    }
    // Con 1 o 2 partidos la fila no llena la rejilla: centrar las tarjetas.
    box.classList.toggle('single', events.length === 1);
    box.classList.toggle('two', events.length === 2);

    box.innerHTML = events.map(function (p) {
      var hs = num(p.home.score), as = num(p.away.score);
      var hw = p.state === 'post' && hs > as, aw = p.state === 'post' && as > hs;
      var scorers = p.goals.length ? '<div class="match-scorers">' + p.goals.map(function (g) {
        var ti = infoOf(g.teamId);
        return esc(g.minute) + ' ' + esc(g.scorer) +
          (g.type && !/^goal$/i.test(g.type) ? ' (' + esc(g.type) + ')' : '') +
          (ti.abbr ? ' <span style="opacity:.7">· ' + esc(ti.abbr) + '</span>' : '');
      }).join('<br>') + '</div>' : '';
      function teamRow(side, winner) {
        var t = side.team || {};
        return '<div class="team-row' + (winner ? ' winner' : '') + '">' + logoImg(t) +
          '<span class="tname">' + esc(t.displayName || t.name || '') + '</span>' +
          '<span class="score">' + (p.state === 'pre' ? '–' : esc(side.score)) + '</span></div>';
      }
      return '<article class="match-card' + (p.state === 'in' ? ' is-live' : '') + '" data-id="' + esc(p.id) + '">' +
        '<div class="match-top">' + statusPill(p) + '<span class="comp-name">Liga MX</span></div>' +
        teamRow(p.home, hw) + teamRow(p.away, aw) + scorers + '</article>';
    }).join('');

    Array.prototype.forEach.call(box.querySelectorAll('.match-card'), function (card) {
      card.addEventListener('click', function () { openDetail(card.getAttribute('data-id')); });
    });
  }

  $('prevDay').addEventListener('click', function () { state.dayOffset--; loadScoreboard(); });
  $('nextDay').addEventListener('click', function () { state.dayOffset++; loadScoreboard(); });
  $('todayBtn').addEventListener('click', function () { state.dayOffset = 0; loadScoreboard(); });

  /* ---------------- TABLA ---------------- */
  function renderStandings() {
    var S = state.season, box = $('standings');
    if (!S || !S.table.length) { box.innerHTML = '<div class="empty">Tabla no disponible por ahora.</div>'; return; }
    var rows = S.table.map(function (r) {
      var info = infoOf(r.id);
      var dots = r.form.length ? '<span class="form-dots">' + r.form.map(function (f) {
        return '<i class="' + esc(f) + '"></i>';
      }).join('') + '</span>' : '<span style="color:var(--muted)">–</span>';
      var zone = r.pos <= 6 ? 'zone-direct' : (r.pos <= 10 ? 'zone-playin' : '');
      return '<tr class="' + zone + '">' +
        '<td class="pos">' + r.pos + '</td>' +
        '<td class="team-cell"><span class="t">' +
          (info.logo ? '<img src="' + esc(info.logo) + '" alt="" loading="lazy">' : '') +
          esc(info.short || info.name || '') + '</span></td>' +
        '<td>' + r.pj + '</td><td>' + r.g + '</td><td>' + r.e + '</td><td>' + r.p + '</td>' +
        '<td>' + r.gf + '</td><td>' + r.gc + '</td><td>' + (r.dif > 0 ? '+' : '') + r.dif + '</td>' +
        '<td class="pts">' + r.pts + '</td><td>' + dots + '</td></tr>';
    }).join('');
    box.innerHTML = '<div class="table-wrap"><table class="standings">' +
      '<thead><tr><th class="pos">#</th><th class="team-cell">Equipo</th><th>PJ</th><th>G</th><th>E</th><th>P</th>' +
      '<th>GF</th><th>GC</th><th>DIF</th><th>PTS</th><th>Forma</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  /* ---------------- GOLEADORES ---------------- */
  var leadBtns = Array.prototype.slice.call(document.querySelectorAll('.lead-btn'));
  leadBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.leaderKind = btn.getAttribute('data-lead');
      leadBtns.forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderLeaders();
    });
  });

  function renderLeaders() {
    var S = state.season, box = $('leaders');
    if (!S) return;
    var html = '';
    if (state.leaderKind === 'goles') {
      var rows = S.scorers.slice(0, 20);
      if (!rows.length) { box.innerHTML = '<div class="empty">Aún no hay goles registrados.</div>'; return; }
      html = rows.map(function (r, i) {
        var info = infoOf(r.teamId);
        return '<div class="leader-row' + (i < 3 ? ' top3' : '') + '">' +
          '<span class="leader-rank">' + (i + 1) + '</span>' +
          '<div class="leader-info"><div class="lname">' + esc(r.name) + '</div>' +
          '<div class="lteam">' + (info.logo ? '<img src="' + esc(info.logo) + '" alt="" loading="lazy">' : '') +
          esc(info.abbr || info.short || '') + '</div></div>' +
          '<div class="leader-stat">' + r.goals + '<small>goles</small></div></div>';
      }).join('');
    } else {
      var cs = S.cleanSheets.slice(0, 10);
      if (!cs.length) { box.innerHTML = '<div class="empty">Sin datos por ahora.</div>'; return; }
      html = cs.map(function (r, i) {
        var info = infoOf(r.teamId);
        return '<div class="leader-row' + (i < 3 ? ' top3' : '') + '">' +
          '<span class="leader-rank">' + (i + 1) + '</span>' +
          '<div class="leader-info"><div class="lname">' + esc(info.name || '') + '</div>' +
          '<div class="lteam">' + (info.logo ? '<img src="' + esc(info.logo) + '" alt="" loading="lazy">' : '') +
          esc(info.abbr || info.short || '') + '</div></div>' +
          '<div class="leader-stat">' + r.n + '<small>vallas<br>invictas</small></div></div>';
      }).join('');
    }
    box.innerHTML = html;
  }

  /* ---------------- EQUIPOS ---------------- */
  function renderTeams() {
    var S = state.season, box = $('teams');
    if (!S || !S.table.length) { box.innerHTML = '<div class="empty">Sin datos de equipos.</div>'; return; }
    box.innerHTML = S.table.map(function (r) {
      var info = infoOf(r.id);
      var dots = r.form.length ? '<span class="form-dots">' + r.form.map(function (f) {
        return '<i class="' + esc(f) + '"></i>';
      }).join('') + '</span>' : '';
      return '<div class="team-card">' +
        (info.logo ? '<img src="' + esc(info.logo) + '" alt="' + esc(info.name || '') + '" loading="lazy">' : '') +
        '<h3>' + esc(info.name || '') + '</h3>' +
        '<div class="record">' + r.g + 'G · ' + r.e + 'E · ' + r.p + 'P</div>' +
        '<div class="gfga">GF ' + r.gf + ' · GC ' + r.gc + ' · ' + r.pts + ' pts</div>' +
        '<div style="margin-top:6px">' + dots + '</div></div>';
    }).join('');
  }

  /* ---------------- DETALLE DEL PARTIDO ---------------- */
  var STAT_LABELS = {
    possessionPct: 'Posesión %', totalShots: 'Tiros', shotsOnTarget: 'Tiros a puerta',
    shotsOffTarget: 'Tiros desviados', blockedShots: 'Tiros bloqueados',
    wonCorners: 'Tiros de esquina', cornerKicks: 'Tiros de esquina',
    foulsCommitted: 'Faltas cometidas', foulsSuffered: 'Faltas recibidas',
    offsides: 'Fueras de juego', saves: 'Atajadas',
    yellowCards: 'Amarillas', redCards: 'Rojas',
    totalPasses: 'Pases', accuratePasses: 'Pases precisos', passPct: 'Precisión de pase %',
    totalCrosses: 'Centros', accurateCrosses: 'Centros precisos',
    totalTackles: 'Entradas', wonTackles: 'Entradas ganadas',
    totalDuels: 'Duelos', wonDuels: 'Duelos ganados',
    totalClearances: 'Despejes', totalInterceptions: 'Intercepciones',
    goalDifference: 'Diferencia de goles', totalGoals: 'Goles', goalAssists: 'Asistencias',
    goalsConceded: 'Goles recibidos'
  };
  function statLabel(name) {
    if (STAT_LABELS[name]) return STAT_LABELS[name];
    return name.replace(/([A-Z])/g, ' $1').replace(/^./, function (c) { return c.toUpperCase(); });
  }

  // Goleador/asistencia de un detalle: soporta forma scoreboard (athletesInvolved)
  // y forma summary (participants[].athlete).
  function detailScorer(x) {
    var names = [];
    if (x.participants && x.participants.length) {
      names = x.participants.map(function (p) { return (p.athlete && p.athlete.displayName) || ''; });
    } else {
      names = (x.athletesInvolved || []).map(function (a) { return a.displayName || ''; });
    }
    var own = !!x.ownGoal || /own goal/i.test((x.type && x.type.text) || '');
    return { scorer: names[0] || '', assist: names[1] || '', ownGoal: own, penalty: !!x.penaltyKick };
  }

  function detailPlayer(x) {
    if (x.participants && x.participants.length) return (x.participants[0].athlete || {}).displayName || '';
    return ((x.athletesInvolved || [])[0] || {}).displayName || '';
  }

  function rosterStat(stats, name) {
    var s = (stats || []).filter(function (x) { return x.name === name; })[0];
    return s ? num(s.value) : 0;
  }

  function openDetail(eventId) {
    var modal = $('modal'), body = $('modalBody');
    modal.classList.remove('hidden');
    body.innerHTML = loadingHTML('Cargando detalle…');
    document.body.style.overflow = 'hidden';
    loadWithCache('sum_' + eventId, ESPN + '/summary?event=' + eventId).then(function (res) {
      body.innerHTML = renderDetail(res.data);
    }).catch(function () {
      body.innerHTML = errorHTML('No se pudo cargar el detalle.');
    });
  }
  function closeDetail() {
    $('modal').classList.add('hidden');
    document.body.style.overflow = '';
  }
  $('modalClose').addEventListener('click', closeDetail);
  $('modal').addEventListener('click', function (e) { if (e.target === $('modal')) closeDetail(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDetail(); });

  function renderDetail(d) {
    var comp = (((d.header || {}).competitions || [])[0]) || {};
    var s = sidesOf({ competitions: [comp] });
    var home = s.home || {}, away = s.away || {};
    var st = ((d.header || {}).statusType) || (comp.status && comp.status.type) || {};
    var isLive = st.state === 'in';
    var clock = (comp.status && comp.status.displayClock) || '';
    var statusTxt = isLive ? ('En vivo · ' + clock)
      : (st.state === 'post' ? 'Final' : fmtDate(new Date(comp.date)) + ' · ' + fmtTime(new Date(comp.date)));

    var details = comp.details || [];
    var goals = details.filter(function (x) { return x.scoringPlay; });
    var cards = details.filter(function (x) { return x.redCard || x.yellowCard; });

    // Descripción del gol desde keyEvents ("cómo" se anotó; ESPN la da en inglés).
    var descByMin = {};
    (d.keyEvents || []).forEach(function (k) {
      var kt = (k.type && k.type.text) || '';
      if (!k.scoringPlay && !/goal/i.test(kt)) return;
      var min = (k.clock && k.clock.displayValue) || '';
      var txt = (k.text || '').replace(/^Goal!\s*[^.]+\.\s*/i, '');
      if (min && txt) descByMin[min] = txt;
    });

    function teamTag(g) {
      var ti = infoOf(g.team && g.team.id);
      if (ti.abbr) return ti.abbr;
      var isH = g.team && home.team && g.team.id === home.team.id;
      return isH ? 'LOC' : 'VIS';
    }
    var goalsHTML = goals.length ? '<div class="detail-section"><h3>Goles</h3>' + goals.map(function (g) {
      var sc = detailScorer(g);
      var min = (g.clock && g.clock.displayValue) || '';
      var desc = descByMin[min] || '';
      var tag = sc.ownGoal ? ' <span style="color:var(--muted)">(autogol)</span>'
        : (sc.penalty ? ' <span style="color:var(--muted)">(penal)</span>' : '');
      return '<div class="goal-row"><span class="goal-min">' + esc(min) + '</span>' +
        '<span>⚽ ' + esc(sc.scorer) + tag +
        (sc.assist ? '<br><span class="goal-assist">Asistencia: ' + esc(sc.assist) + '</span>' : '') +
        (desc ? '<br><span class="goal-desc">' + esc(desc) + '</span>' : '') + '</span>' +
        '<span class="g-team">' + esc(teamTag(g)) + '</span></div>';
    }).join('') + '</div>' : '';

    var cardsHTML = cards.length ? '<div class="detail-section"><h3>Tarjetas</h3>' + cards.map(function (c) {
      return '<div class="goal-row"><span class="goal-min">' + esc((c.clock && c.clock.displayValue) || '') + '</span>' +
        '<span class="card-icon">' + (c.redCard ? '🟥' : '🟨') + ' ' +
        esc(detailPlayer(c)) + '</span>' +
        '<span class="g-team">' + esc(teamTag(c)) + '</span></div>';
    }).join('') + '</div>' : '';

    // Alineaciones (cuando ESPN las publica: partidos en vivo y finalizados).
    var lineupsHTML = '';
    var rosters = d.rosters || [];
    if (rosters.length) {
      lineupsHTML = '<div class="detail-section"><h3>Alineaciones</h3><div class="lineup-grid">' +
        rosters.map(function (r) {
          var tn = (r.team && (r.team.displayName || r.team.name)) || '';
          var starters = (r.roster || []).filter(function (p) { return p.starter; });
          var subs = (r.roster || []).filter(function (p) { return !p.starter; });
          function prow(p) {
            var nm = (p.athlete && (p.athlete.displayName || p.athlete.shortName)) || '';
            var pos = (p.position && p.position.abbreviation) || '';
            var gg = rosterStat(p.stats, 'totalGoals'), aa = rosterStat(p.stats, 'goalAssists');
            var ga = (gg || aa) ? ' <span class="pstat">' + (gg ? gg + 'G' : '') + ((gg && aa) ? ' ' : '') + (aa ? aa + 'A' : '') + '</span>' : '';
            var sub = (p.subbedIn || p.subbedOut) ? ' <span class="pstat">⇄</span>' : '';
            return '<li><span>' + esc(p.jersey ? p.jersey + ' · ' : '') + esc(nm) + '</span>' +
              '<span>' + esc(pos) + ga + sub + '</span></li>';
          }
          return '<div class="lineup-team"><h4>' + esc(tn) +
            (r.formation ? ' <span style="color:var(--muted);font-weight:400">· ' + esc(r.formation) + '</span>' : '') + '</h4>' +
            '<ul>' + starters.map(prow).join('') + '</ul>' +
            (subs.length ? '<h4 style="margin-top:10px">Suplentes</h4><ul>' + subs.map(prow).join('') + '</ul>' : '') +
            '</div>';
        }).join('') + '</div></div>';
    }

    var bsTeams = ((d.boxscore || {}).teams || []);
    var bsHome = bsTeams.filter(function (t) { return home.team && t.team && t.team.id === home.team.id; })[0] || bsTeams[0] || {};
    var bsAway = bsTeams.filter(function (t) { return away.team && t.team && t.team.id === away.team.id; })[0] || bsTeams[1] || {};
    var statsHTML = '';
    if ((bsHome.statistics || []).length && (bsAway.statistics || []).length) {
      var mapA = {};
      (bsAway.statistics || []).forEach(function (x) { mapA[x.name] = x.displayValue; });
      var rows = (bsHome.statistics || []).map(function (x) {
        var hv = x.displayValue, av = mapA[x.name];
        if (hv == null || av == null) return '';
        var hn = num(hv), an = num(av);
        var label = '<div class="stat-bar-label"><span class="sl-h">' + esc(hv) +
          '</span><span class="sl-name">' + esc(statLabel(x.name)) + '</span><span class="sl-a">' + esc(av) + '</span></div>';
        if (!isFinite(hn) || !isFinite(an) || (hn === 0 && an === 0 && String(hv) !== '0')) return '<div class="stat-bar-row">' + label + '</div>';
        var total = hn + an, hp = total ? Math.round(hn / total * 100) : 50;
        return '<div class="stat-bar-row">' + label +
          '<div class="stat-bars"><div class="bar h"><i style="width:' + hp + '%"></i></div>' +
          '<div class="bar a"><i style="width:' + (100 - hp) + '%"></i></div></div></div>';
      }).join('');
      if (rows) statsHTML = '<div class="detail-section"><h3>Estadísticas</h3>' + rows + '</div>';
    }

    var venue = comp.venue ? '<div class="detail-meta">' + esc(comp.venue.fullName || '') +
      (comp.venue.address && comp.venue.address.city ? ' · ' + esc(comp.venue.address.city) : '') + '</div>' : '';

    return '<div class="detail-head"><div class="d-status">' +
      (isLive ? '<span class="status-pill in"><span class="pulse"></span> ' + esc(clock || 'EN VIVO') + '</span>'
              : '<span class="status-pill ' + (st.state === 'post' ? 'post' : 'pre') + '">' + esc(statusTxt) + '</span>') +
      '</div><div class="detail-teams">' +
      '<div class="detail-team">' + logoImg(home.team) + '<span class="dt-name">' + esc((home.team || {}).displayName || '') + '</span></div>' +
      '<div class="detail-score">' + esc(home.score == null ? '–' : home.score) + ' – ' + esc(away.score == null ? '–' : away.score) + '</div>' +
      '<div class="detail-team">' + logoImg(away.team) + '<span class="dt-name">' + esc((away.team || {}).displayName || '') + '</span></div>' +
      '</div>' + venue + '</div>' + goalsHTML + cardsHTML + lineupsHTML + statsHTML;
  }

  /* ---------------- header / refresh ---------------- */
  function updateHeader() {
    var anyLive = false, latest = 0;
    if (state.scoreboard && state.scoreboard.data) {
      (state.scoreboard.data.events || []).forEach(function (e) {
        if (e.status && e.status.type && e.status.type.state === 'in') anyLive = true;
      });
      latest = state.lastOk[state.scoreboard.key] || 0;
    }
    if (state.lastOk.season && state.lastOk.season > latest) latest = state.lastOk.season;
    $('liveBadge').classList.toggle('hidden', !anyLive);
    $('updatedAt').textContent = latest ? 'Actualizado ' + fmtTime(new Date(latest)) : '';
  }

  function loadCurrentTab(force) {
    if (state.tab === 'partidos') return loadScoreboard(force);
    if (state.tab === 'tabla') {
      return ensureSeason('standings', 'Calculando tabla…', force).then(renderStandings).catch(function () {});
    }
    if (state.tab === 'goleadores') {
      return ensureSeason('leaders', 'Calculando goleadores…', force).then(renderLeaders).catch(function () {});
    }
    if (state.tab === 'equipos') {
      return ensureSeason('teams', 'Cargando equipos…', force).then(renderTeams).catch(function () {});
    }
    return Promise.resolve();
  }

  function scheduleRefresh() {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(function () {
      if (document.hidden) return;
      loadCurrentTab(true).then(updateHeader);
    }, 30000);
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) loadCurrentTab(true).then(updateHeader);
  });

  /* ---------------- init ---------------- */
  dbg('Liga MX Tracker init', new Date().toISOString());
  loadScoreboard();
  loadSeason().then(updateHeader).catch(function () {});
})();
