window.__ModuleLoader__.load({
  id: "dsh-subagent-cleanup",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, "__esModule", { value: true });

    const react = require("react");
    const h = react.createElement;
    const { useState, useEffect, useCallback, useMemo } = react;

    const name = "dsh-subagent-cleanup";
    const inject = ["slots", "locale"];
    const NS = "settings.subagent-cleanup";
    const ROUTE = "/subagent-cleanup/catalog";
    const CSS_ID = "dsh-subagent-cleanup-css";
    let sessionsService = null;
    let rootCtx = null;

    async function syncHostUiProjections(parentIds) {
      if (!sessionsService && typeof rootCtx?.get === "function") {
        try {
          sessionsService = rootCtx.get("sessions") || null;
        } catch { /* sessions service optional */ }
      }
      if (!sessionsService) return;
      const unique = [...new Set((parentIds || []).filter((id) => typeof id === "string" && id !== ""))];
      if (unique.length === 0) return;
      const mgr = sessionsService.manager;
      for (const id of unique) {
        try {
          const store = mgr?.projectionStores?.get?.(id);
          if (store?.rows instanceof Map) {
            store.rows.delete("subagentCatalog");
            if (typeof store.changed === "function") store.changed("subagentCatalog");
          }
          mgr?.projectionLoads?.delete?.(id);
        } catch { /* ignore internal store mismatch */ }
      }
      if (typeof sessionsService.refreshProjections === "function") {
        await Promise.allSettled(unique.map((id) => Promise.resolve(sessionsService.refreshProjections(id))));
      }
      if (typeof sessionsService.refresh === "function") {
        try { await Promise.resolve(sessionsService.refresh()); } catch { /* best-effort */ }
      }
    }

    const zh = {
      navTitle: "子代理总览",
      subtitle: "安全清理已完成的子代理（先移入可撤回回收站，再同步宿主内存与界面，永不碰主会话）",
      refresh: "刷新",
      pruneGhosts: "一键清幽灵",
      tabList: "子代理列表",
      tabTrash: "回收站",
      tabReminder: "定时轻量提醒",
      statParents: "父会话",
      statTotal: "子代理总数",
      statCleanable: "可安全清理",
      statRunning: "运行中受保护",
      statGhosts: "幽灵条目",
      statSize: "占用空间",
      selectAllCleanable: "全选可清理项",
      clearSelection: "取消选择",
      deleteSelected: "移入回收站并清除",
      confirmDeleteSelected: "确认将已选 {n} 项移入回收站？（可随时恢复）",
      confirmDeleteOne: "确认清除「{name}」？",
      confirmBtn: "确认清除",
      cancelBtn: "取消",
      loading: "正在加载子代理总览…",
      emptyParents: "当前没有任何包含子代理的会话，非常干净。",
      emptyTrash: "回收站暂无记录。",
      restoreBtn: "一键恢复",
      restoredTag: "已恢复",
      runningTip: "运行中受保护，无法清除",
      liveTip: "活跃会话，默认跳过（可在确认后清理）",
      ghostTag: "幽灵（会话已不存在）",
      catalogOnlyTag: "仅移除列表记录，保留底层存储",
      protectedTag: "状态待确认，已保护",
      runningTag: "运行中",
      liveTag: "活跃",
      coldTag: "已结束",
      cleanOne: "清除",
      groupSelectCleanable: "选本组可清理",
      reminderTitle: "定时轻量提醒（不自动删除）",
      reminderDesc: "开启后由 DSH 原生定时任务按时只读检查一次子代理数量；达到阈值时才简短提醒你来此页手动处理，绝不擅自删文件。",
      reminderUnavailable: "当前 profile 未启用 schedule 服务，定时提醒不可用。",
      reminderEnable: "开启定时轻量提醒",
      reminderSession: "接收提醒的主会话",
      reminderFreq: "提醒频率",
      freqDaily: "每天",
      freqWeekly: "每周",
      reminderTime: "提醒时间",
      reminderWeekdays: "每周几",
      reminderMinCount: "最小触发阈值（条数）",
      reminderSave: "保存提醒设置",
      reminderNextRun: "下次检查时间：",
      reminderOff: "当前未开启定时提醒。",
    };

    const en = {
      navTitle: "Subagents",
      subtitle: "Safely clean finished subagents (moves directories to restorable trash and syncs host memory + UI).",
      refresh: "Refresh",
      pruneGhosts: "Prune Ghosts",
      tabList: "Subagents",
      tabTrash: "Trash",
      tabReminder: "Scheduled Reminder",
      statParents: "Parents",
      statTotal: "Total",
      statCleanable: "Cleanable",
      statRunning: "Running",
      statGhosts: "Ghosts",
      statSize: "Disk Size",
      selectAllCleanable: "Select Cleanable",
      clearSelection: "Clear Selection",
      deleteSelected: "Move to Trash & Clear",
      confirmDeleteSelected: "Move {n} selected subagent(s) to restorable trash?",
      confirmDeleteOne: "Move \"{name}\" to trash?",
      confirmBtn: "Confirm",
      cancelBtn: "Cancel",
      loading: "Loading subagents overview…",
      emptyParents: "No sessions have subagent entries.",
      emptyTrash: "Trash is empty.",
      restoreBtn: "Restore",
      restoredTag: "Restored",
      runningTip: "Running subagents are protected",
      liveTip: "Live session",
      ghostTag: "Ghost",
      catalogOnlyTag: "Catalog only; stored data is retained",
      protectedTag: "Unverified; protected",
      runningTag: "RUNNING",
      liveTag: "Live",
      coldTag: "Idle",
      cleanOne: "Clear",
      groupSelectCleanable: "Select cleanable",
      reminderTitle: "Scheduled Light Reminder (Read-only)",
      reminderDesc: "Runs a lightweight read-only check on schedule and nudges you to clean here only when the threshold is reached.",
      reminderUnavailable: "Schedule service is unavailable in this profile.",
      reminderEnable: "Enable scheduled reminder",
      reminderSession: "Target main session",
      reminderFreq: "Frequency",
      freqDaily: "Daily",
      freqWeekly: "Weekly",
      reminderTime: "Time",
      reminderWeekdays: "Weekdays",
      reminderMinCount: "Minimum threshold",
      reminderSave: "Save Reminder",
      reminderNextRun: "Next check: ",
      reminderOff: "Scheduled reminder is off.",
    };

    let translate = (k) => k;
    function t(key, vars) {
      let s = translate(key) || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          s = s.replaceAll(`{${k}}`, String(v));
        }
      }
      return s;
    }

    function ensureCss() {
      if (typeof document === "undefined") return;
      if (document.getElementById(CSS_ID)) return;
      const style = document.createElement("style");
      style.id = CSS_ID;
      style.textContent = `
        .dshsc-wrap { display:flex; flex-direction:column; gap:14px; padding:4px 2px 24px; color:var(--dsw-alias-text-primary, inherit); font-size:13px; }
        .dshsc-head { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:12px; }
        .dshsc-title { font-size:18px; font-weight:600; margin:0 0 4px; }
        .dshsc-sub { font-size:12px; opacity:0.75; margin:0; }
        .dshsc-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
        .dshsc-btn { padding:6px 12px; border-radius:8px; border:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28)); background:var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08)); color:inherit; cursor:pointer; font-size:12px; font-weight:500; }
        .dshsc-btn:hover:not(:disabled) { opacity:0.88; }
        .dshsc-btn:disabled { opacity:0.45; cursor:not-allowed; }
        .dshsc-btn-primary { background:#2563eb; border-color:#2563eb; color:#fff; }
        .dshsc-btn-danger { background:#dc2626; border-color:#dc2626; color:#fff; }
        .dshsc-stats { display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:8px; }
        .dshsc-stat { padding:10px 12px; border-radius:10px; border:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.2)); background:var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.06)); }
        .dshsc-stat-val { font-size:16px; font-weight:600; }
        .dshsc-stat-lbl { font-size:11px; opacity:0.7; margin-top:2px; }
        .dshsc-tabs { display:flex; gap:6px; border-bottom:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.2)); padding-bottom:8px; }
        .dshsc-tab { padding:6px 14px; border-radius:8px; border:none; background:transparent; color:inherit; cursor:pointer; font-size:13px; opacity:0.72; }
        .dshsc-tab.on { background:var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.14)); font-weight:600; opacity:1; }
        .dshsc-banner { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 12px; border-radius:10px; font-size:12px; border:1px solid; }
        .dshsc-banner.ok { background:rgba(22,163,74,0.12); border-color:rgba(22,163,74,0.35); }
        .dshsc-banner.err { background:rgba(220,38,38,0.12); border-color:rgba(220,38,38,0.35); }
        .dshsc-banner.warn { background:rgba(217,119,6,0.12); border-color:rgba(217,119,6,0.4); }
        .dshsc-card { border:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.22)); border-radius:10px; overflow:hidden; background:var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.04)); }
        .dshsc-card-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; background:rgba(128,128,128,0.06); cursor:pointer; }
        .dshsc-row { display:flex; align-items:center; gap:10px; padding:8px 12px; border-top:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.14)); }
        .dshsc-row-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
        .dshsc-row-title { font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .dshsc-row-meta { font-size:11px; opacity:0.72; display:flex; gap:10px; flex-wrap:wrap; }
        .dshsc-badge { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; border:1px solid rgba(128,128,128,0.28); }
        .dshsc-badge.run { background:rgba(37,99,235,0.16); border-color:rgba(37,99,235,0.4); }
        .dshsc-badge.ghost { background:rgba(220,38,38,0.14); border-color:rgba(220,38,38,0.38); }
        .dshsc-badge.live { background:rgba(217,119,6,0.14); border-color:rgba(217,119,6,0.38); }
        .dshsc-form { display:flex; flex-direction:column; gap:12px; padding:14px; }
        .dshsc-field { display:flex; flex-direction:column; gap:4px; max-width:420px; }
        .dshsc-input { padding:6px 10px; border-radius:8px; border:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.3)); background:transparent; color:inherit; font-size:13px; }
        .dshsc-days { display:flex; gap:6px; flex-wrap:wrap; }
        .dshsc-day { padding:4px 10px; border-radius:6px; border:1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.3)); cursor:pointer; font-size:12px; background:transparent; color:inherit; }
        .dshsc-day.on { background:#2563eb; border-color:#2563eb; color:#fff; }
      `;
      document.head.appendChild(style);
    }

    async function apiCall(body) {
      const url = typeof window !== "undefined" ? new URL(ROUTE, window.location.origin).toString() : ROUTE;
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-subagent-cleanup": "1",
        },
        body: JSON.stringify(body),
      });
      if (res.status === 401 || res.status === 403 || res.status === 503) {
        throw new Error(`DSH 会话授权不可用（HTTP ${res.status}），请在已登录的宿主页面重新打开设置。`);
      }
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    function isProtected(item) {
      return Boolean(item.protected || item.running || item.sessionLive || item.agentLive);
    }

    function fmtBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1048576).toFixed(1)} MB`;
    }

    function fmtTime(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "-";
      try {
        return new Date(ms).toLocaleString();
      } catch {
        return new Date(ms).toISOString();
      }
    }

    const WEEKDAY_LABELS = [
      [1, "周一"], [2, "周二"], [3, "周三"], [4, "周四"], [5, "周五"], [6, "周六"], [7, "周日"],
    ];

    function SubagentOverviewSection() {
      const [tab, setTab] = useState("list");
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState(false);
      const [data, setData] = useState(null);
      const [notice, setNotice] = useState(null);
      const [selected, setSelected] = useState({});
      const [collapsed, setCollapsed] = useState({});
      const [confirmAction, setConfirmAction] = useState(null);

      // Reminder form state
      const [remEnabled, setRemEnabled] = useState(false);
      const [remSession, setRemSession] = useState("");
      const [remFreq, setRemFreq] = useState("daily");
      const [remTime, setRemTime] = useState("21:30");
      const [remWeekdays, setRemWeekdays] = useState([5]);
      const [remMinCount, setRemMinCount] = useState(3);

      const loadOverview = useCallback(async () => {
        setLoading(true);
        try {
          const res = await apiCall({ op: "overview" });
          setData(res);
          const r = res.reminder || {};
          setRemEnabled(Boolean(r.enabled));
          setRemFreq(r.frequency === "weekly" ? "weekly" : "daily");
          setRemTime(r.time || "21:30");
          setRemWeekdays(Array.isArray(r.weekdays) && r.weekdays.length ? r.weekdays : [5]);
          setRemMinCount(Number(r.minCount) || 3);
          if (r.sessionId) {
            setRemSession(r.sessionId);
          } else if (Array.isArray(res.mainSessions) && res.mainSessions.length > 0) {
            setRemSession((prev) => prev || res.mainSessions[0].id);
          }
        } catch (err) {
          setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        ensureCss();
        void loadOverview();
      }, [loadOverview]);

      const selectedByParent = useMemo(() => {
        const out = {};
        if (!data?.parents) return out;
        for (const p of data.parents) {
          const ids = [];
          for (const item of p.items) {
            if (!isProtected(item) && selected[`${p.parent}:${item.id}`]) ids.push(item.id);
          }
          if (ids.length > 0) out[p.parent] = ids;
        }
        return out;
      }, [data, selected]);

      const totalSelected = useMemo(
        () => Object.values(selectedByParent).reduce((s, arr) => s + arr.length, 0),
        [selectedByParent],
      );

      const toggleOne = (parentId, childId) => {
        const key = `${parentId}:${childId}`;
        setSelected((prev) => ({ ...prev, [key]: !prev[key] }));
      };

      const selectCleanableForParents = (parents) => {
        const next = { ...selected };
        for (const p of parents) {
          for (const item of p.items) {
            if (!isProtected(item)) {
              next[`${p.parent}:${item.id}`] = true;
            }
          }
        }
        setSelected(next);
      };

      const runDeleteBatches = async (batches) => {
        setBusy(true);
        setConfirmAction(null);
        try {
          let totalDropped = 0;
          let catalogOnly = 0;
          let lastTrash = "";
          for (const { parentId, ids } of batches) {
            const res = await apiCall({ op: "delete-to-trash", parent: parentId, ids });
            totalDropped += Array.isArray(res.dropped) ? res.dropped.length : ids.length;
            catalogOnly += res.catalogOnlyCount ?? 0;
            if (res.trashDir) lastTrash = res.trashDir;
          }
          setSelected({});
          await syncHostUiProjections(batches.map((b) => b.parentId));
          setNotice({
            kind: "ok",
            text: `已移除 ${totalDropped} 条列表记录并同步界面${catalogOnly ? `（其中 ${catalogOnly} 条保留底层存储）` : ""}${lastTrash ? `（可随时在「回收站」Tab 一键恢复：${lastTrash}）` : ""}`,
          });
          await loadOverview();
        } catch (err) {
          setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const runPruneGhosts = async () => {
        setBusy(true);
        try {
          const res = await apiCall({ op: "prune-ghosts" });
          const changed = Array.isArray(res.changedParents) ? res.changedParents : (data?.parents || []).map((p) => p.parent);
          await syncHostUiProjections(changed);
          setNotice({ kind: "ok", text: `已清理 ${res.ghostsDropped ?? 0} 条幽灵条目。` });
          await loadOverview();
        } catch (err) {
          setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const runRestoreTrash = async (trashName) => {
        setBusy(true);
        try {
          const res = await apiCall({ op: "restore-trash", trashName });
          await syncHostUiProjections(res.parentSession ? [res.parentSession] : []);
          setNotice({
            kind: "ok",
            text: `已恢复 ${res.restoredPlaces ?? 0} 处文件并回填父会话列表。`,
          });
          await loadOverview();
        } catch (err) {
          setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const saveReminder = async () => {
        setBusy(true);
        try {
          const res = await apiCall({
            op: "reminder-set",
            enabled: remEnabled,
            sessionId: remSession,
            frequency: remFreq,
            time: remTime,
            weekdays: remWeekdays,
            minCount: Number(remMinCount) || 3,
          });
          setNotice({
            kind: "ok",
            text: res.enabled
              ? `定时轻量提醒已保存（下次检查：${res.nextRunAt ? new Date(res.nextRunAt).toLocaleString() : remTime}）`
              : "已关闭定时提醒。",
          });
          await loadOverview();
        } catch (err) {
          setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const summary = data?.summary || {};
      const parents = data?.parents || [];
      const trashList = data?.trash || [];
      const mainSessions = data?.mainSessions || [];
      const reminder = data?.reminder || {};

      return h("div", { className: "dshsc-wrap" },
        h("div", { className: "dshsc-head" },
          h("div", null,
            h("h2", { className: "dshsc-title" }, t("navTitle")),
            h("p", { className: "dshsc-sub" }, t("subtitle")),
          ),
          h("div", { className: "dshsc-actions" },
            summary.ghostCount > 0 && h("button", {
              className: "dshsc-btn",
              disabled: busy || loading,
              onClick: runPruneGhosts,
            }, `${t("pruneGhosts")} (${summary.ghostCount})`),
            h("button", {
              className: "dshsc-btn",
              disabled: busy || loading,
              onClick: loadOverview,
            }, t("refresh")),
          ),
        ),

        notice && h("div", { className: `dshsc-banner ${notice.kind}` },
          h("span", null, notice.text),
          h("button", { className: "dshsc-btn", onClick: () => setNotice(null) }, "×"),
        ),

        h("div", { className: "dshsc-stats" },
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, summary.parentCount ?? "-"), h("div", { className: "dshsc-stat-lbl" }, t("statParents"))),
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, summary.totalSubagents ?? "-"), h("div", { className: "dshsc-stat-lbl" }, t("statTotal"))),
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, summary.cleanableCount ?? "-"), h("div", { className: "dshsc-stat-lbl" }, t("statCleanable"))),
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, summary.runningCount ?? "-"), h("div", { className: "dshsc-stat-lbl" }, t("statRunning"))),
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, summary.ghostCount ?? "-"), h("div", { className: "dshsc-stat-lbl" }, t("statGhosts"))),
          h("div", { className: "dshsc-stat" }, h("div", { className: "dshsc-stat-val" }, fmtBytes(summary.totalBytes)), h("div", { className: "dshsc-stat-lbl" }, t("statSize"))),
        ),

        h("div", { className: "dshsc-tabs" },
          h("button", { className: `dshsc-tab ${tab === "list" ? "on" : ""}`, onClick: () => setTab("list") }, `${t("tabList")} (${summary.totalSubagents ?? 0})`),
          h("button", { className: `dshsc-tab ${tab === "trash" ? "on" : ""}`, onClick: () => setTab("trash") }, `${t("tabTrash")} (${trashList.length})`),
          h("button", { className: `dshsc-tab ${tab === "reminder" ? "on" : ""}`, onClick: () => setTab("reminder") }, `${t("tabReminder")}${reminder.enabled ? " ●" : ""}`),
        ),

        loading && !data && h("div", { style: { padding: "20px 0", opacity: 0.7 } }, t("loading")),

        tab === "list" && data && h(react.Fragment, null,
          parents.length > 0 && h("div", { className: "dshsc-actions" },
            h("button", { className: "dshsc-btn", disabled: busy, onClick: () => selectCleanableForParents(parents) }, t("selectAllCleanable")),
            totalSelected > 0 && h("button", { className: "dshsc-btn", disabled: busy, onClick: () => setSelected({}) }, t("clearSelection")),
            totalSelected > 0 && h("button", {
              className: "dshsc-btn dshsc-btn-danger",
              disabled: busy,
              onClick: () => setConfirmAction({
                label: t("confirmDeleteSelected", { n: totalSelected }),
                batches: Object.entries(selectedByParent).map(([parentId, ids]) => ({ parentId, ids })),
              }),
            }, `${t("deleteSelected")} (${totalSelected})`),
          ),

          confirmAction && h("div", { className: "dshsc-banner warn" },
            h("span", null, confirmAction.label),
            h("div", { className: "dshsc-actions" },
              h("button", {
                className: "dshsc-btn dshsc-btn-danger",
                disabled: busy,
                onClick: () => runDeleteBatches(confirmAction.batches),
              }, t("confirmBtn")),
              h("button", {
                className: "dshsc-btn",
                disabled: busy,
                onClick: () => setConfirmAction(null),
              }, t("cancelBtn")),
            ),
          ),

          parents.length === 0 && h("div", { style: { opacity: 0.7, padding: "12px 0" } }, t("emptyParents")),

          parents.map((p) => {
            const isCollapsed = Boolean(collapsed[p.parent]);
            return h("div", { key: p.parent, className: "dshsc-card" },
              h("div", {
                className: "dshsc-card-head",
                onClick: () => setCollapsed((prev) => ({ ...prev, [p.parent]: !prev[p.parent] })),
              },
                h("div", null,
                  h("strong", null, p.title || p.parent),
                  h("span", { style: { marginLeft: 8, fontSize: 11, opacity: 0.7 } }, `${p.parent.slice(0, 18)}… · ${p.entries} 条`),
                  p.live && h("span", { className: "dshsc-badge live", style: { marginLeft: 8 } }, t("liveTag")),
                ),
                h("button", {
                  className: "dshsc-btn",
                  onClick: (e) => {
                    e.stopPropagation();
                    selectCleanableForParents([p]);
                  },
                }, t("groupSelectCleanable")),
              ),
              !isCollapsed && p.items.map((item) => {
                const key = `${p.parent}:${item.id}`;
                const protectedItem = isProtected(item);
                const displayName = item.label || item.name || item.id.slice(0, 12);
                return h("div", { key: item.id, className: "dshsc-row" },
                  h("input", {
                    type: "checkbox",
                    disabled: protectedItem || busy,
                    checked: !protectedItem && Boolean(selected[key]),
                    title: item.running ? t("runningTip") : item.sessionLive ? t("liveTip") : "",
                    onChange: () => toggleOne(p.parent, item.id),
                  }),
                  h("div", { className: "dshsc-row-main" },
                    h("div", { className: "dshsc-row-title" }, displayName),
                    h("div", { className: "dshsc-row-meta" },
                      h("span", null, item.id),
                      h("span", null, fmtTime(item.createdAt)),
                      item.mode && h("span", null, item.mode),
                      item.dirExists && !item.catalogOnly ? h("span", null, fmtBytes(item.sizeBytes)) : null,
                    ),
                  ),
                  item.running && h("span", { className: "dshsc-badge run" }, t("runningTag")),
                  !item.running && protectedItem && h("span", { className: "dshsc-badge live" },
                    t(item.sessionLive || item.agentLive ? "liveTag" : "protectedTag")),
                  !protectedItem && item.catalogOnly && h("span", { className: "dshsc-badge" }, t("catalogOnlyTag")),
                  (item.ghost ?? (!item.dirExists && !item.catalogOnly)) && h("span", { className: "dshsc-badge ghost" }, t("ghostTag")),
                  !protectedItem && h("button", {
                    className: "dshsc-btn",
                    disabled: busy,
                    onClick: () => setConfirmAction({
                      label: t("confirmDeleteOne", { name: displayName }),
                      batches: [{ parentId: p.parent, ids: [item.id] }],
                    }),
                  }, t("cleanOne")),
                );
              }),
            );
          }),
        ),

        tab === "trash" && h("div", { className: "dshsc-card" },
          trashList.length === 0 && h("div", { style: { padding: 16, opacity: 0.7 } }, t("emptyTrash")),
          trashList.map((tr) => h("div", { key: tr.trashName, className: "dshsc-row" },
            h("div", { className: "dshsc-row-main" },
              h("div", { className: "dshsc-row-title" }, `${tr.trashName}（${tr.itemCount} 个子代理 · ${fmtBytes(tr.totalSize)}）`),
              h("div", { className: "dshsc-row-meta" },
                h("span", null, `父会话: ${tr.parentSession || "-"}`),
                tr.labels && tr.labels.length > 0 && h("span", null, tr.labels.join(", ")),
              ),
            ),
            tr.canRestore
              ? h("button", { className: "dshsc-btn dshsc-btn-primary", disabled: busy, onClick: () => runRestoreTrash(tr.trashName) }, t("restoreBtn"))
              : h("span", { className: "dshsc-badge" }, t("restoredTag")),
          )),
        ),

        tab === "reminder" && h("div", { className: "dshsc-card" },
          h("div", { className: "dshsc-form" },
            h("div", null,
              h("strong", null, t("reminderTitle")),
              h("p", { className: "dshsc-sub", style: { marginTop: 4 } }, t("reminderDesc")),
            ),
            reminder.available === false
              ? h("div", { className: "dshsc-banner warn" }, t("reminderUnavailable"))
              : h(react.Fragment, null,
                h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
                  h("input", { type: "checkbox", checked: remEnabled, onChange: (e) => setRemEnabled(e.target.checked) }),
                  h("span", null, t("reminderEnable")),
                ),
                h("div", { className: "dshsc-field" },
                  h("label", null, t("reminderSession")),
                  h("select", { className: "dshsc-input", value: remSession, onChange: (e) => setRemSession(e.target.value) },
                    mainSessions.map((m) => h("option", { key: m.id, value: m.id }, `${m.title || m.id} (${m.entries} 条)`)),
                  ),
                ),
                h("div", { className: "dshsc-field" },
                  h("label", null, t("reminderFreq")),
                  h("select", { className: "dshsc-input", value: remFreq, onChange: (e) => setRemFreq(e.target.value) },
                    h("option", { value: "daily" }, t("freqDaily")),
                    h("option", { value: "weekly" }, t("freqWeekly")),
                  ),
                ),
                remFreq === "weekly" && h("div", { className: "dshsc-field" },
                  h("label", null, t("reminderWeekdays")),
                  h("div", { className: "dshsc-days" },
                    WEEKDAY_LABELS.map(([num, lbl]) => {
                      const on = remWeekdays.includes(num);
                      return h("button", {
                        key: num,
                        type: "button",
                        className: `dshsc-day ${on ? "on" : ""}`,
                        onClick: () => setRemWeekdays((prev) => (prev.includes(num) ? prev.filter((x) => x !== num) : [...prev, num].sort())),
                      }, lbl);
                    }),
                  ),
                ),
                h("div", { className: "dshsc-field" },
                  h("label", null, t("reminderTime")),
                  h("input", { className: "dshsc-input", type: "time", value: remTime, onChange: (e) => setRemTime(e.target.value) }),
                ),
                h("div", { className: "dshsc-field" },
                  h("label", null, t("reminderMinCount")),
                  h("input", { className: "dshsc-input", type: "number", min: 1, max: 500, value: remMinCount, onChange: (e) => setRemMinCount(e.target.value) }),
                ),
                h("div", { style: { fontSize: 12, opacity: 0.75 } },
                  reminder.enabled && reminder.nextRunAt
                    ? `${t("reminderNextRun")}${new Date(reminder.nextRunAt).toLocaleString()}`
                    : t("reminderOff"),
                ),
                h("div", { className: "dshsc-actions" },
                  h("button", { className: "dshsc-btn dshsc-btn-primary", disabled: busy, onClick: saveReminder }, t("reminderSave")),
                ),
              ),
          ),
        ),
      );
    }

    function apply(ctx) {
      rootCtx = ctx;
      sessionsService = null;
      if (typeof ctx.get === "function") {
        try {
          const existing = ctx.get("sessions");
          if (existing) sessionsService = existing;
        } catch { /* sessions service optional */ }
      }
      if (typeof ctx.inject === "function") {
        try {
          ctx.inject(["sessions"], (scope) => {
            const svc = typeof scope?.get === "function" ? scope.get("sessions") : scope?.sessions;
            if (svc) sessionsService = svc;
            return () => { if (sessionsService === svc) sessionsService = null; };
          });
        } catch { /* sessions service optional */ }
      }
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-subagent-cleanup: locale");
      const boundT = ctx.locale.bind(NS);
      translate = boundT;
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "subagent-overview",
        order: 115,
        label: () => boundT("navTitle"),
      }, SubagentOverviewSection));
      return () => {
        if (rootCtx === ctx) {
          rootCtx = null;
          sessionsService = null;
        }
      };
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
