/**
 * dsh-fleet Client half.
 *
 * Registers the read-only relationship canvas as one `conversation.view`.
 * Every node, edge and status comes from the live Session catalog
 * (`sessions.list` root hook): a Spawned child is a Session whose
 * `parentId` names its parent, so the L0 -> L1 -> L2 chain is the real
 * catalog, never a re-derived guess. The fleet ledger values that only the
 * Host owns (step progress, verdict, conflicts) are not invented here; the
 * ledger panel reports them as missing until the Host command supplies them.
 *
 * @module dsh-fleet/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-fleet',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'fleet'
    const VIEW_ID = 'fleet-map'
    /** Columns are the three delegation levels; a deeper spawn clamps into L2. */
    const LEVELS = [
      { key: 'L0', title: 'L0 主会话' },
      { key: 'L1', title: 'L1 子智能体' },
      { key: 'L2', title: 'L2 更下层子智能体' },
    ]
    const STATUS_LABEL = { running: '进行中', idle: '空闲' }
    /** Stable empty snapshots for the hook fallbacks. */
    const EMPTY_SESSIONS = { byId: {} }
    const EMPTY_WORKSPACES = { items: [], archivedSessionIds: [], pinnedSessionIds: [] }
    const EMPTY_LIST = Object.freeze([])

    /**
     * Navigation shared by the two seats the design splits across columns: the
     * sidebar picks a screen and the main-area layer renders it. A tiny store
     * keeps them in step without either one owning the other.
     */
    const nav = { screen: 'overview', workspaceId: undefined, category: 'regular', query: '', visible: true }
    const navListeners = new Set()
    function setNav(patch) {
      Object.assign(nav, patch)
      for (const listener of navListeners) listener()
    }
    /** Subscribe one component to the shared navigation. */
    function useNav() {
      const [, bump] = useState(0)
      useEffect(() => {
        const listener = () => bump((value) => value + 1)
        navListeners.add(listener)
        return () => { navListeners.delete(listener) }
      }, [])
      return nav
    }

    const DICT = {
      zh: {
        view: '关系画布',
        emptyTitle: '此会话还没有子会话',
        emptyHint: '委派开始后，这里会按 L0 → L1 → L2 展示派生链。',
        mapTitle: '派生关系',
        summary: (a, b) => `${a} 个子智能体 · ${b} 个更下层`,
        ledger: '节点台账',
        noLedger: '台账缺失',
        noLedgerHint: '步骤进度、评审判定与冲突由 Host 台账提供，当前只有会话目录数据。',
        stepProgress: '步骤进度',
        verdict: '评审判定',
        conflict: '冲突',
        exec: '执行配置',
        info: '会话信息',
        model: '模型',
        policy: '评审策略',
        concurrency: '并发',
        reviewers: '评审者',
        childId: 'childId',
        parentId: 'parentId',
        startedAt: '开始时间',
        cwd: '工作目录',
        status: '运行状态',
        unnamed: '未命名会话',
        none: '—',
        more: (n) => `另有 ${n} 个更深层子会话`,
        wsTitle: '工作区',
        sessionsTitle: '会话',
        workspaceHint: '选择一个工作区查看它的会话',
        colWorkspace: '工作区',
        colCategory: '分类',
        searchResult: '搜索结果',
        fleetSummary: (n) => `${n} 个直属子会话`,
        childOf: (name) => `隶属 ${name}`,
        allWorkspaces: '全部工作区',
        currentWorkspace: '当前工作区',
        regular: '普通会话',
        fleetCategory: 'Fleet',
        sessionCount: (n) => `${n} 个会话`,
        searchWorkspace: '搜索会话名称',
        noSessions: '没有会话',
        noWorkspaceSessions: '暂无会话',
        searchEmpty: '无匹配结果',
        justNow: '刚刚',
        agoMinute: (n) => `${n}分钟`,
        agoHour: (n) => `${n}小时`,
        agoDay: (n) => `${n}天`,
        rename: '重命名',
        archive: '归档',
        restore: '恢复',
        renamePrompt: '新的名称',
        renameWorkspace: '重命名工作区',
        pinnedSection: '已置顶',
        expandRest: (n) => `展开其余 ${n} 个会话`,
        collapseList: '收起',
        foldDone: (n) => `${n} 空闲`,
        runningCount: (n) => `${n} 进行中`,
        idleCount: (n) => `${n} 空闲`,
        archivedSection: '已归档',
        newWorkspace: '新建工作区',
        actionFailed: '失败：',
      },
      en: {
        view: 'Relationship map',
        emptyTitle: 'This session has no children yet',
        emptyHint: 'Once delegation starts, the L0 → L1 → L2 chain appears here.',
        mapTitle: 'Spawn tree',
        summary: (a, b) => `${a} subagents · ${b} deeper`,
        ledger: 'Node ledger',
        noLedger: 'Ledger unavailable',
        noLedgerHint: 'Step progress, verdict and conflicts come from the Host ledger; only the Session catalog is available right now.',
        stepProgress: 'Step progress',
        verdict: 'Verdict',
        conflict: 'Conflict',
        exec: 'Execution config',
        info: 'Session',
        model: 'Model',
        policy: 'Policy',
        concurrency: 'Concurrency',
        reviewers: 'Reviewers',
        childId: 'childId',
        parentId: 'parentId',
        startedAt: 'Started',
        cwd: 'Working directory',
        status: 'Run state',
        unnamed: 'Untitled session',
        none: '—',
        more: (n) => `${n} deeper session(s)`,
        wsTitle: 'Workspaces',
        sessionsTitle: 'Sessions',
        workspaceHint: 'Pick a workspace to see its sessions',
        colWorkspace: 'Workspace',
        colCategory: 'Category',
        searchResult: 'Results',
        fleetSummary: (n) => `${n} direct children`,
        childOf: (name) => `under ${name}`,
        allWorkspaces: 'All workspaces',
        currentWorkspace: 'Current workspace',
        regular: 'Sessions',
        fleetCategory: 'Fleet',
        sessionCount: (n) => `${n} session(s)`,
        searchWorkspace: 'Search sessions in this workspace',
        noSessions: 'No sessions',
        noWorkspaceSessions: 'This workspace has no sessions yet',
        searchEmpty: 'No matching sessions',
        justNow: 'just now',
        agoMinute: (n) => `${n}m`,
        agoHour: (n) => `${n}h`,
        agoDay: (n) => `${n}d`,
        rename: 'Rename',
        archive: 'Archive',
        restore: 'Restore',
        renamePrompt: 'New name',
        renameWorkspace: 'Rename workspace',
        archivedSection: 'Archived',
        newWorkspace: 'New workspace',
        actionFailed: ' failed: ',
      },
    }

    /** Inline stylesheet; rendered by the component so unmounting removes it. */
    const CSS = `.fleet-view { display: flex; flex-direction: column; gap: 14px; padding: 16px 18px 22px; min-height: 0; color: var(--dsw-alias-label-primary); }
.fleet-map { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.fleet-map-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.fleet-map-top h2 { margin: 0; font-size: 14px; font-weight: 650; }
.fleet-map-meta { display: flex; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.fleet-grid { position: relative; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 40px; padding: 14px; }
.fleet-wires { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; color: var(--dsw-alias-border-l2); --fleet-wire-active: var(--dsw-alias-brand-primary); }
.fleet-column { position: relative; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.fleet-column-label { font-size: 11px; letter-spacing: .04em; color: var(--dsw-alias-label-secondary); }
.fleet-nodes { display: flex; flex-direction: column; gap: 8px; max-height: min(52vh, 460px); overflow-y: auto; overflow-x: hidden; padding-right: 2px; }
.fleet-node { display: flex; align-items: center; gap: 8px; padding: 6px 9px; text-align: left; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-base); color: inherit; cursor: pointer; min-width: 0; font-size: 12.5px; }
.fleet-node:hover { border-color: var(--dsw-alias-brand-primary); }
.fleet-node[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-base)); }
.fleet-node-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fleet-kind { flex: none; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.fleet-mono { font-family: var(--fleet-mono, Consolas, monospace); font-size: 11px; }
.fleet-node-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 600; }
.fleet-node-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.fleet-status { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fleet-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.fleet-status[data-status="running"] { color: var(--dsw-alias-brand-primary); }
.fleet-status[data-status="idle"] { color: var(--dsw-alias-state-idle-primary); }
.fleet-empty { padding: 28px 18px; text-align: center; }
.fleet-empty b { display: block; font-size: 14px; }
.fleet-empty span { display: block; margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.fleet-ledger { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.fleet-ledger-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; padding: 11px 14px; background: transparent; border: 0; color: inherit; cursor: pointer; text-align: left; }
.fleet-ledger-summary { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 13px; }
.fleet-ledger-summary b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fleet-ledger-action { font-size: 12px; color: var(--dsw-alias-brand-primary); white-space: nowrap; }
.fleet-ledger-body { padding: 0 14px 14px; display: flex; flex-direction: column; gap: 12px; }
.fleet-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px 16px; margin: 0; }
.fleet-facts > div { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.fleet-facts dt { flex: none; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fleet-facts dd { margin: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fleet-group-title { margin: 0 0 6px; font-size: 11px; font-weight: 650; color: var(--dsw-alias-label-secondary); letter-spacing: .04em; }
.fleet-missing { display: flex; flex-direction: column; gap: 3px; padding: 9px 11px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 6px; }
.fleet-missing b { font-size: 12px; }
.fleet-missing span { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fleet-tally { display: inline-flex; align-items: center; gap: 4px; padding: 0 6px; border-radius: 10px; font-size: 11px; }
.fleet-tally[data-status="running"] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.fleet-tally[data-status="idle"] { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.fleet-fold { width: 100%; padding: 5px 9px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 11px; cursor: pointer; }
.fleet-fold:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }

/* Sidebar browsing region */
.fl-browser { display: flex; flex-direction: column; gap: 2px; min-height: 0; padding: 2px 2px 6px; color: var(--dsw-alias-label-primary); }
.fl-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 6px 4px; }
.fl-head span { font-size: 11px; letter-spacing: .04em; color: var(--dsw-alias-label-secondary); }
.fl-links { display: flex; flex-direction: column; gap: 2px; padding: 0 2px 6px; }
.fl-link { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 30px; padding: 5px 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; text-align: left; cursor: pointer; }
.fl-link:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.fl-link[aria-current] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); border-color: var(--dsw-alias-border-l1); font-weight: 600; }
.fl-link i { width: 13px; height: 13px; border-radius: 3px; border: 1px solid currentColor; flex: none; }
.fl-link .fl-grid { border: 0; background: linear-gradient(currentColor,currentColor) left top/5px 5px no-repeat, linear-gradient(currentColor,currentColor) right top/5px 5px no-repeat, linear-gradient(currentColor,currentColor) left bottom/5px 5px no-repeat, linear-gradient(currentColor,currentColor) right bottom/5px 5px no-repeat; }
.fl-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-divider { height: 1px; margin: 2px 6px 6px; background: var(--dsw-alias-border-l1); }
.fl-scroll { min-height: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 4px; padding: 0 2px; }
.fl-ws { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; padding: 8px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: inherit; cursor: pointer; text-align: left; }
.fl-ws:hover { border-color: var(--dsw-alias-brand-primary); }
.fl-ws b { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-ws small { flex: none; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fl-search { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; margin: 0 2px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); }
.fl-search input { flex: 1; min-width: 0; border: 0; background: transparent; color: inherit; font-size: 11.5px; outline: none; }
.fl-cats { display: flex; flex-direction: column; gap: 3px; padding: 0 2px 6px; }
.fl-cat { display: flex; align-items: center; gap: 7px; width: 100%; padding: 6px 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer; text-align: left; }
.fl-cat:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.fl-cat[aria-pressed="true"] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); border-color: var(--dsw-alias-border-l1); font-weight: 600; }
.fl-cat b { flex: 1; font-weight: inherit; }
.fl-cat small { font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
.fl-session { display: flex; flex-direction: column; gap: 3px; width: 100%; padding: 7px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: inherit; cursor: pointer; text-align: left; }
.fl-session:hover { border-color: var(--dsw-alias-brand-primary); }
.fl-session b { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-meta { display: flex; align-items: center; gap: 6px; font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
.fl-tag { padding: 0 4px; border-radius: 3px; border: 1px solid var(--dsw-alias-border-l1); font-size: 9.5px; letter-spacing: .03em; }
.fl-tag[data-level="L0"] { color: var(--dsw-alias-brand-primary); border-color: currentColor; }
.fl-tag[data-level="L1"] { color: var(--dsw-alias-label-secondary); }
.fl-tag[data-level="L2"] { color: var(--dsw-alias-label-secondary); opacity: .8; }
.fl-indent-1 { margin-left: 10px; }
.fl-indent-2 { margin-left: 20px; }
.fl-muted { padding: 10px 8px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.fl-pin { flex: none; font-size: 10px; color: var(--dsw-alias-brand-primary); }
.fl-more { width: 100%; margin-top: 6px; padding: 5px 8px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 11px; cursor: pointer; }
.fl-more:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
.fl-row { display: flex; align-items: center; gap: 4px; width: 100%; min-height: 28px; border: 1px solid transparent; border-radius: 6px; color: var(--dsw-alias-label-primary); font-size: 12px; }
.fl-row:hover { background: var(--dsw-alias-bg-layer-2); }
.fl-row-main { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; min-height: 26px; padding: 3px 7px; border: 0; border-radius: 6px; background: transparent; color: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.fl-row-main:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.fl-row-actions { display: flex; align-items: center; gap: 2px; flex: none; padding-right: 2px; opacity: 0; transition: opacity .12s ease; }
.fl-row:hover .fl-row-actions, .fl-row:focus-within .fl-row-actions { opacity: 1; }
.fl-row-actions button { display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1; cursor: pointer; }
.fl-row-actions button:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l1); }
.fl-mini { display: grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 5px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1; cursor: pointer; }
.fl-mini:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
.fl-head-tools { display: flex; align-items: center; gap: 6px; }
.fl-archived { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1); }
.fl-notice { margin: 8px 2px 0; padding: 7px 9px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 6px; color: var(--dsw-alias-state-error-primary); font-size: 11px; }
.fl-role { flex: none; min-width: 16px; font-family: var(--fleet-mono, Consolas, monospace); font-size: 10px; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); }
.fl-role[data-level="L0"] { color: var(--dsw-alias-brand-primary); font-weight: 700; }
.fl-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.fl-dot[data-status="running"] { background: var(--dsw-alias-brand-primary); }
.fl-row-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-row-time { flex: none; font-size: 10px; color: var(--dsw-alias-label-secondary); }

/* Main-area pages rendered through shell.overlay */
.fl-overlay { position: fixed; z-index: 6; overflow: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.fl-page { padding: 22px 26px 28px; min-height: 100%; }
.fl-page h1 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -.01em; }
.fl-page-sub { margin-top: 4px; margin-bottom: 18px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.fl-page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.fl-page-head .fl-page-sub { margin-bottom: 0; }
.fl-search-wide { margin: 0; width: 260px; height: 32px; }
.fl-cardgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; }
.fl-card { display: flex; flex-direction: column; gap: 6px; padding: 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: inherit; text-align: left; cursor: pointer; }
.fl-card:hover { border-color: var(--dsw-alias-brand-primary); }
.fl-card b { font-size: 13px; font-weight: 600; }
.fl-card small { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fl-flow { position: relative; display: grid; grid-template-columns: 180px 200px minmax(0, 1fr); gap: 38px; align-items: start; }
.fl-arrow-canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; color: var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); }
.fl-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.fl-col-label { font-size: 11px; letter-spacing: .04em; color: var(--dsw-alias-label-secondary); }
.fl-node { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: inherit; font-size: 12.5px; text-align: left; }
.fl-node-btn { cursor: pointer; }
.fl-node-btn:hover { border-color: var(--dsw-alias-brand-primary); }
.fl-node[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.fl-node small { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.fl-results { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.fl-result-card { display: flex; flex-direction: column; gap: 7px; padding: 12px 13px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: inherit; text-align: left; cursor: pointer; }
.fl-result-card:hover { border-color: var(--dsw-alias-brand-primary); }
.fl-result-card b { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-result-meta { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
`

    /** Keep the sheet list shared by every mounted canvas. */
    function Styles() {
      return h('style', null, CSS)
    }

    /** Title of one catalog row, falling back to its identity. */
    function titleOf(row, t) {
      const title = row === undefined ? '' : String(row.displayTitle ?? '')
      return title.length > 0 ? title : t('unnamed')
    }

    /** Walk `parentId` to the topmost known ancestor. */
    function rootOf(byId, startId) {
      let cursor = startId
      for (let guard = 0; guard < 128; guard += 1) {
        const row = byId[cursor]
        if (row === undefined) return startId
        const parent = row.parentId
        if (parent === undefined || byId[parent] === undefined) return cursor
        cursor = parent
      }
      return startId
    }

    /** Depth-first child index keyed by parent id, each sibling list newest first. */
    function indexChildren(byId) {
      const children = new Map()
      for (const id of Object.keys(byId)) {
        const parent = byId[id].parentId
        if (parent === undefined || byId[parent] === undefined) continue
        const bucket = children.get(parent)
        if (bucket === undefined) children.set(parent, [id])
        else bucket.push(id)
      }
      for (const bucket of children.values()) {
        bucket.sort((left, right) => (byId[right].updatedAt ?? 0) - (byId[left].updatedAt ?? 0))
      }
      return children
    }

    /**
     * Split the tree into the three delegation columns. A depth past L2 clamps
     * into the L2 column so the canvas keeps the design's three lanes.
     * @returns the columns plus the deeper rows that were clamped.
     */
    function buildColumns(byId, rootId) {
      const children = indexChildren(byId)
      const leads = [rootId]
      const workstreams = children.get(rootId) ?? []
      const executors = []
      for (const workstream of workstreams) {
        for (const child of children.get(workstream) ?? []) executors.push(child)
      }
      const clamped = []
      const seen = new Set([rootId, ...workstreams, ...executors])
      const queue = [...executors]
      while (queue.length > 0) {
        const current = queue.shift()
        for (const child of children.get(current) ?? []) {
          if (seen.has(child)) continue
          seen.add(child)
          clamped.push(child)
          queue.push(child)
        }
      }
      return { columns: [leads, workstreams, executors], clamped, children, workstreamCount: workstreams.length, executorCount: executors.length }
    }

    /** Compact identity for dense cards; the full id stays in the title. */
    function shortId(id) {
      const raw = String(id)
      const bare = raw.startsWith('session-') ? raw.slice(8) : raw
      return bare.slice(0, 8)
    }

    function kindOf(levelIndex, clamped) {
      if (clamped) return '更深层'
      return ['主会话', '子智能体', '子智能体'][levelIndex] ?? '会话'
    }

    function statusOf(byId, id) {
      const row = byId[id]
      return row !== undefined && row.running === true ? 'running' : 'idle'
    }

    /** Compact relative age for a sidebar row, matching the design's "5分钟" form. */
    function formatAgo(value, t) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      const minutes = Math.floor(Math.max(0, Date.now() - value) / 60000)
      if (minutes < 1) return t('justNow')
      if (minutes < 60) return t('agoMinute', minutes)
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('agoHour', hours)
      return t('agoDay', Math.floor(hours / 24))
    }

    function formatTime(value) {      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      const date = new Date(value)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    function Status(props) {
      const { status } = props
      return h('span', { className: 'fleet-status', 'data-status': status },
        h('i', { className: 'fleet-dot', 'aria-hidden': 'true' }),
        STATUS_LABEL[status] ?? status)
    }

    function Facts(props) {
      const { entries, t } = props
      return h('dl', { className: 'fleet-facts' }, entries.map(([key, value], index) =>
        h('div', { key: `${key}-${index}` },
          h('dt', null, t(key)),
          h('dd', { title: value }, value))))
    }

    /** Bezier wires between the measured node boxes of the three columns. */
    function useWires(gridRef, signature) {
      const frame = useRef(0)
      const draw = useCallback(() => {
        const grid = gridRef.current
        if (grid === null) return
        const canvas = grid.querySelector('canvas.fleet-wires')
        if (canvas === null) return
        const pen = canvas.getContext('2d')
        if (pen === null) return
        const bounds = grid.getBoundingClientRect()
        if (bounds.width === 0 || bounds.height === 0) return
        const ratio = Math.min(2, window.devicePixelRatio || 1)
        const width = Math.round(bounds.width * ratio)
        const height = Math.round(bounds.height * ratio)
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width
          canvas.height = height
        }
        pen.setTransform(ratio, 0, 0, ratio, 0, 0)
        pen.clearRect(0, 0, bounds.width, bounds.height)
        const styles = getComputedStyle(canvas)
        const root = getComputedStyle(grid)
        const secondary = root.getPropertyValue('--dsw-alias-label-secondary').trim()
        const brand = root.getPropertyValue('--dsw-alias-brand-primary').trim()
        const normal = secondary.length > 0 ? secondary : styles.color
        const active = brand.length > 0 ? brand : normal
        // Orthogonal bus routing: one vertical trunk per parent, offsets so
        // neighbouring trunks never sit on the same x, and no two edges share
        // a start point (which is what made the beziers pile up before).
        const trunks = new Map()
        for (const node of grid.querySelectorAll('[data-parent-wire]')) {
          const parentId = node.getAttribute('data-parent-wire')
          if (parentId === null || parentId === '') continue
          const parent = grid.querySelector(`[data-fleet-node="${parentId}"]`)
          if (parent === null) continue
          const group = trunks.get(parentId)
          const edge = { parent, child: node, active: node.getAttribute('aria-pressed') === 'true' }
          if (group === undefined) trunks.set(parentId, [edge])
          else group.push(edge)
        }
        const ordered = [...trunks.entries()].sort((left, right) =>
          left[1][0].parent.getBoundingClientRect().top - right[1][0].parent.getBoundingClientRect().top)
        for (const [index, [, group]] of ordered.entries()) {
          const a = group[0].parent.getBoundingClientRect()
          const parentX = a.right - bounds.left
          const parentY = a.top + a.height / 2 - bounds.top
          const minChildLeft = Math.min(...group.map((edge) => edge.child.getBoundingClientRect().left - bounds.left))
          const corridor = Math.max(12, minChildLeft - parentX - 10)
          const trunkX = parentX + Math.min(10 + index * 6, corridor)
          const centres = group.map((edge) => {
            const b = edge.child.getBoundingClientRect()
            return b.top + b.height / 2 - bounds.top
          })
          const top = Math.min(parentY, ...centres)
          const bottom = Math.max(parentY, ...centres)
          pen.strokeStyle = normal
          pen.globalAlpha = 0.8
          pen.lineCap = 'round'
          pen.lineJoin = 'round'
          pen.lineWidth = 1.25
          pen.beginPath()
          pen.moveTo(parentX, parentY)
          pen.lineTo(trunkX, parentY)
          pen.moveTo(trunkX, top)
          pen.lineTo(trunkX, bottom)
          pen.stroke()
          for (const [order, edge] of group.entries()) {
            const b = edge.child.getBoundingClientRect()
            const cy = centres[order]
            const cx = b.left - bounds.left - 3
            pen.strokeStyle = edge.active ? active : normal
            pen.globalAlpha = edge.active ? 1 : 0.72
            pen.lineWidth = edge.active ? 1.8 : 1
            pen.beginPath()
            pen.moveTo(trunkX, cy)
            pen.lineTo(cx, cy)
            pen.moveTo(cx - 5, cy - 3)
            pen.lineTo(cx, cy)
            pen.lineTo(cx - 5, cy + 3)
            pen.stroke()
          }
          pen.globalAlpha = 1
        }
      }, [gridRef])
      useEffect(() => {
        const grid = gridRef.current
        if (grid === null) return undefined
        const schedule = () => {
          cancelAnimationFrame(frame.current)
          frame.current = requestAnimationFrame(draw)
        }
        schedule()
        const observer = new ResizeObserver(schedule)
        observer.observe(grid)
        window.addEventListener('resize', schedule)
        return () => {
          cancelAnimationFrame(frame.current)
          observer.disconnect()
          window.removeEventListener('resize', schedule)
        }
      }, [draw, gridRef, signature])
    }

    function FleetNode(props) {
      const { id, levelIndex, clamped, parentId, byId, selected, onSelect, t } = props
      const status = statusOf(byId, id)
      return h('button', {
        type: 'button',
        className: 'fleet-node',
        'data-fleet-node': id,
        'data-parent-wire': parentId ?? '',
        'aria-pressed': selected ? 'true' : 'false',
        onClick: () => onSelect(id),
        title: id,
      },
        h('span', { className: 'fleet-kind' }, kindOf(levelIndex, clamped)),
        h('span', { className: 'fleet-node-title' }, titleOf(byId[id], t)),
        h('span', { className: 'fleet-mono fleet-node-id' }, shortId(id)),
        h(Status, { status }))
    }
    function Ledger(props) {
      const { id, byId, t } = props
      const [open, setOpen] = useState(true)
      if (id === undefined) return null
      const row = byId[id] ?? {}
      return h('section', { className: 'fleet-ledger', 'aria-label': t('ledger') },
        h('button', {
          type: 'button',
          className: 'fleet-ledger-head',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen(!open),
        },
          h('span', { className: 'fleet-ledger-summary' },
            h('span', { className: 'fleet-mono' }, id),
            h('b', null, titleOf(byId[id], t)),
            h(Status, { status: statusOf(byId, id) })),
          h('span', { className: 'fleet-ledger-action' }, `${t('ledger')} ${open ? '▾' : '▸'}`)),
        open ? h('div', { className: 'fleet-ledger-body' },
          h('div', { className: 'fleet-missing' },
            h('b', null, t('noLedger')),
            h('span', null, t('noLedgerHint'))),
          h('section', null,
            h('h3', { className: 'fleet-group-title' }, t('info')),
            h(Facts, {
              t,
              entries: [
                ['childId', id],
                ['parentId', row.parentId ?? t('none')],
                ['startedAt', formatTime(row.updatedAt)],
                ['cwd', row.cwd ?? t('none')],
                ['status', STATUS_LABEL[statusOf(byId, id)] ?? t('none')],
              ],
            }))) : null)
    }

    function FleetMapView(props) {
      const { sessionId, dict, useSessions } = props
      const t = useMemo(() => (key, ...args) => {
        const value = dict[key]
        if (typeof value === 'function') return value(...args)
        return value ?? key
      }, [dict])
      const byId = useSessions((state) => state.byId)
      const gridRef = useRef(null)
      const [selectedId, setSelectedId] = useState(undefined)
      const [expandedBranches, setExpandedBranches] = useState(() => new Set())

      const tree = useMemo(() => {
        if (sessionId === undefined) return undefined
        const rootId = rootOf(byId, sessionId)
        return { rootId, ...buildColumns(byId, rootId) }
      }, [byId, sessionId])

      const signature = tree === undefined ? '' : tree.columns.map((column) => column.join(',')).join('|')
      useWires(gridRef, `${signature}#${selectedId ?? ''}`)

      useEffect(() => {
        if (tree === undefined) return
        const current = selectedId
        if (current !== undefined && byId[current] !== undefined) return
        setSelectedId(tree.rootId)
      }, [byId, selectedId, tree])

      if (tree === undefined) return h(Styles)
      const hasChildren = tree.workstreamCount + tree.executorCount + tree.clamped.length > 0
      if (!hasChildren) {
        return h('div', { className: 'fleet-view' },
          h(Styles),
          h('div', { className: 'fleet-empty' },
            h('b', null, t('emptyTitle')),
            h('span', null, t('emptyHint'))))
      }

      const onSelect = (id) => setSelectedId(id)
      const nodeFor = (id, levelIndex, clamped) => h(FleetNode, {
        key: clamped === true ? `c-${id}` : id,
        id,
        levelIndex,
        clamped: clamped === true,
        parentId: byId[id] === undefined ? undefined : byId[id].parentId,
        byId,
        selected: id === selectedId,
        onSelect,
        t,
      })
      const allIds = [...tree.columns[0], ...tree.columns[1], ...tree.columns[2], ...tree.clamped]
      const tally = summarize(byId, allIds)

      // Finished branch members fold into one chip per parent, so a wide run
      // still reads as a map instead of a wall of finished rows.
      const executorsByParent = new Map()
      for (const id of tree.columns[2]) {
        const parent = byId[id]?.parentId ?? ''
        const bucket = executorsByParent.get(parent)
        if (bucket === undefined) executorsByParent.set(parent, [id])
        else bucket.push(id)
      }
      const toggleBranch = (parent) => {
        const next = new Set(expandedBranches)
        if (next.has(parent)) next.delete(parent)
        else next.add(parent)
        setExpandedBranches(next)
      }

      const columns = tree.columns.map((ids, levelIndex) =>
        h('div', { className: 'fleet-column', key: LEVELS[levelIndex].key },
          h('span', { className: 'fleet-column-label' }, LEVELS[levelIndex].title),
          h('div', { className: 'fleet-nodes' },
            levelIndex !== 2
              ? ids.map((id) => nodeFor(id, levelIndex))
              : [...executorsByParent.entries()].flatMap(([parent, members]) => {
                const running = members.filter((id) => statusOf(byId, id) === 'running')
                const finished = members.filter((id) => statusOf(byId, id) !== 'running')
                const open = expandedBranches.has(parent)
                const rows = running.map((id) => nodeFor(id, 2))
                if (finished.length > 0) {
                  rows.push(h('button', {
                    key: `fold-${parent}`,
                    type: 'button',
                    className: 'fleet-fold',
                    'aria-expanded': open ? 'true' : 'false',
                    onClick: () => toggleBranch(parent),
                  }, open ? t('collapseList') : t('foldDone', finished.length)))
                }
                if (open) for (const id of finished) rows.push(nodeFor(id, 2))
                return rows
              }),
            levelIndex === 2 ? tree.clamped.map((id) => nodeFor(id, 2, true)) : null)))

      return h('div', { className: 'fleet-view' },
        h(Styles),
        h('section', { className: 'fleet-map', 'aria-label': t('mapTitle') },
          h('header', { className: 'fleet-map-top' },
            h('h2', null, t('mapTitle')),
            h('div', { className: 'fleet-map-meta' },
              h('span', { className: 'fleet-tally', 'data-status': 'running' }, t('runningCount', tally.running)),
              h('span', { className: 'fleet-tally', 'data-status': 'idle' }, t('idleCount', tally.idle)),
              h('span', null, t('summary', tree.workstreamCount, tree.executorCount)),
              tree.clamped.length > 0 ? h('span', null, t('more', tree.clamped.length)) : null)),
          h('div', { className: 'fleet-grid', ref: gridRef },
            h('canvas', { className: 'fleet-wires', 'aria-hidden': 'true' }),
            columns)),
        h(Ledger, { id: selectedId, byId, t }))
    }

    /** Pinned sessions lead the list; the rest keep their incoming order. */
    function pinnedFirst(ids, pinned) {
      if (pinned.size === 0) return ids
      const head = ids.filter((id) => pinned.has(id))
      if (head.length === 0) return ids
      return [...head, ...ids.filter((id) => !pinned.has(id))]
    }

    /** Status tally for a set of sessions, used by the stats strip and chips. */
    function summarize(byId, ids) {
      const counts = { running: 0, idle: 0 }
      for (const id of ids) {
        const row = byId[id]
        if (row === undefined) continue
        if (row.running === true) counts.running += 1
        else counts.idle += 1
      }
      return counts
    }

    /** A live Session that has not moved for a while is worth flagging. */
    const STALE_MS = 10 * 60 * 1000
    function isStale(row) {
      return row !== undefined && row.running === true && typeof row.updatedAt === 'number' && Date.now() - row.updatedAt > STALE_MS
    }

    /** One workspace's sessions split into single sessions and spawn trees. */
    function groupWorkspace(byId, sessionIds) {
      const present = new Set(sessionIds)
      const children = indexChildren(byId)
      const regular = []
      const fleets = []
      for (const id of sessionIds) {
        const row = byId[id]
        if (row === undefined) continue
        const parent = row.parentId
        const rootedHere = parent === undefined || !present.has(parent)
        if (!rootedHere) continue
        // A spawned child may live outside this workspace's list, so the tree
        // decision uses the whole catalog while nesting stays inside the list.
        const allKids = children.get(id) ?? []
        const kids = allKids.filter((child) => present.has(child))
        if (allKids.length === 0) regular.push(id)
        else fleets.push({ rootId: id, kids, totalKids: allKids.length })
      }
      return { regular, fleets }
    }

    function SessionCard(props) {
      const { id, level, byId, indent, onOpen, t } = props
      const row = byId[id] ?? {}
      const className = `fl-session${indent > 0 ? ` fl-indent-${indent}` : ''}`
      return h('button', { type: 'button', className, onClick: () => onOpen(id), title: id },
        h('b', null, titleOf(byId[id], t)),
        h('span', { className: 'fl-meta' },
          level === undefined ? null : h('span', { className: 'fl-tag', 'data-level': level }, level),
          h(Status, { status: statusOf(byId, id) }),
          h('span', { className: 'fleet-mono' }, id)))
    }

    /** Degrade to an empty catalog when the owning plugin supplies no hook. */
    function useEmptySessions(selector) {
      return selector(EMPTY_SESSIONS)
    }
    function useEmptyWorkspaces(selector) {
      return selector(EMPTY_WORKSPACES)
    }

    /**
     * The design's left column: a 全部工作区 / 当前工作区 pair over a Session
     * list whose rows carry their spawn role (L0/L1/L2) and run state, so the
     * hierarchy is readable without opening the canvas.
     */
    function FleetSidebar(props) {
      const { dict } = props
      const useSessions = typeof props.useSessions === 'function' ? props.useSessions : useEmptySessions
      const useWorkspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : useEmptyWorkspaces
      const actions = props.actions ?? {}
      const sessions = useSessions((state) => state.byId)
      const workspaceState = useWorkspaces((state) => state)
      const t = useCallback((key, ...args) => {
        const value = dict[key]
        if (typeof value === 'function') return value(...args)
        return value ?? key
      }, [dict])
      const state = useNav()
      const screen = state.screen
      const activeId = state.workspaceId
      const query = state.query
      const setScreen = (next) => setNav({ screen: next, visible: true })
      const setActiveId = (next) => setNav({ workspaceId: next })
      const setQuery = (next) => setNav({ query: next })
      const [notice, setNotice] = useState('')
      const [showArchived, setShowArchived] = useState(false)
      const showNotice = useCallback((text) => {
        setNotice(text)
        window.setTimeout(() => setNotice(''), 5000)
      }, [])
      /** Run one action, surfacing a refusal instead of swallowing it. */
      const run = useCallback(async (label, task) => {
        try {
          await task()
        } catch (error) {
          const message = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
          showNotice(`${label}${t('actionFailed')}${message}`)
        }
      }, [showNotice, t])

      const workspaces = workspaceState?.items ?? EMPTY_LIST
      const archived = useMemo(() => new Set(workspaceState?.archivedSessionIds ?? []), [workspaceState])
      const pinned = useMemo(() => new Set(workspaceState?.pinnedSessionIds ?? []), [workspaceState])
      const [expandedList, setExpandedList] = useState(false)

      // Land on the workspace that moved most recently, like the shipped browser.
      useEffect(() => {
        if (activeId !== undefined || workspaces.length === 0) return
        let best
        let bestAt = -1
        for (const workspace of workspaces) {
          for (const id of workspace.sessionIds) {
            const at = sessions[id]?.updatedAt ?? 0
            if (at > bestAt) { bestAt = at; best = workspace }
          }
        }
        if (best !== undefined) setActiveId(best.workspaceId)
      }, [activeId, sessions, workspaces])

      const active = workspaces.find((workspace) => workspace.workspaceId === activeId)
      const live = active === undefined ? [] : active.sessionIds.filter((id) => !archived.has(id) && sessions[id] !== undefined)
      const groups = groupWorkspace(sessions, live)
      const childrenOf = indexChildren(sessions)
      const needle = query.trim().toLowerCase()
      const matches = (id) => `${titleOf(sessions[id], t)} ${id}`.toLowerCase().includes(needle)
      const open = (id) => { try { actions.openSession(id) } catch (error) { console.warn('fleet: openSession failed', error) } }

      const row = (id, level, indent, archivedRow) => {
        const summary = sessions[id] ?? {}
        const running = statusOf(sessions, id) === 'running'
        const label = formatAgo(summary.updatedAt, t)
        const rename = () => {
          const current = titleOf(sessions[id], t)
          const next = window.prompt(t('renamePrompt'), current)
          if (next === null) return
          const trimmed = next.trim()
          if (trimmed.length === 0 || trimmed === current) return
          run(t('rename'), () => actions.renameSession(id, trimmed))
        }
        return h('div', {
          key: id,
          className: `fl-row${indent > 0 ? ` fl-indent-${indent}` : ''}`,
          'data-session': id,
        },
          h('button', {
            type: 'button',
            className: 'fl-row-main',
            onClick: archivedRow === true ? undefined : () => open(id),
            title: `${id}${summary.cwd === undefined ? '' : ` · ${summary.cwd}`}`,
          },
            level === undefined ? null : h('span', { className: 'fl-role', 'data-level': level }, level),
            h('i', { className: 'fl-dot', 'data-status': running ? 'running' : 'idle', 'aria-hidden': 'true' }),
            h('span', { className: 'fl-row-title' }, titleOf(sessions[id], t)),
            pinned.has(id) ? h('span', { className: 'fl-pin', title: t('pinnedSection') }, '⌖') : null,
            label.length > 0 ? h('span', { className: 'fl-row-time' }, label) : null),
          h('span', { className: 'fl-row-actions' },
            archivedRow === true
              ? h('button', { type: 'button', title: t('restore'), 'data-action': 'restore', onClick: () => run(t('restore'), () => actions.unarchiveSession(id)) }, '↩')
              : h('button', { type: 'button', title: t('rename'), 'data-action': 'rename', onClick: rename }, '✎'),
            archivedRow === true
              ? null
              : h('button', { type: 'button', title: t('archive'), 'data-action': 'archive', onClick: () => run(t('archive'), () => actions.archiveSession(id)) }, '⌫')))
      }

      const list = needle.length > 0
        ? live.filter(matches).map((id) => row(id, undefined, 0))
        : [
          ...pinnedFirst(live, pinned).flatMap((id) => {
            const fleet = groups.fleets.find((item) => item.rootId === id)
            if (fleet === undefined) return [row(id, undefined, 0)]
            const rows = [row(fleet.rootId, 'L0', 0)]
            for (const kid of fleet.kids) {
              rows.push(row(kid, 'L1', 1))
              for (const grand of childrenOf.get(kid) ?? []) {
                if (!live.includes(grand)) continue
                rows.push(row(grand, 'L2', 2))
              }
            }
            return rows
          }),
          ...groups.regular.filter((id) => !pinned.has(id)).map((id) => row(id, undefined, 0)),
        ]

      const LIST_LIMIT = 8
      const overflow = needle.length === 0 && list.length > LIST_LIMIT
      const visibleList = overflow && !expandedList ? list.slice(0, LIST_LIMIT) : list

      const navLinks = (allCurrent) => h('div', { className: 'fl-links' },
        h('button', {
          type: 'button',
          className: 'fl-link',
          ...(allCurrent ? { 'aria-current': 'true' } : {}),
          onClick: () => setScreen('overview'),
        },
          h('i', { className: 'fl-grid', 'aria-hidden': 'true' }),
          h('span', { className: 'fl-name' }, t('allWorkspaces'))),
        active === undefined ? null : h('button', {
          type: 'button',
          className: 'fl-link',
          ...(allCurrent ? {} : { 'aria-current': 'true' }),
          onClick: () => setScreen('workspace'),
        },
          h('i', { 'aria-hidden': 'true' }),
          h('span', { className: 'fl-name' }, active.title)))

      const archivedRows = active === undefined
        ? []
        : active.sessionIds.filter((id) => archived.has(id) && sessions[id] !== undefined)

      if (screen === 'overview') {
        return h('div', { className: 'fl-browser' },
          h(Styles),
          navLinks(true),
          h('div', { className: 'fl-head' },
            h('span', null, t('allWorkspaces')),
            h('button', {
              type: 'button',
              className: 'fl-mini',
              title: t('newWorkspace'),
              onClick: () => run(t('newWorkspace'), () => actions.createWorkspace()),
            }, '+')),
          h('div', { className: 'fl-divider' }),
          h('div', { className: 'fl-scroll' },
            workspaces.map((workspace) => {
              const count = workspace.sessionIds.filter((id) => !archived.has(id) && sessions[id] !== undefined).length
              return h('button', {
                key: workspace.workspaceId,
                type: 'button',
                className: 'fl-ws',
                title: workspace.path,
                onClick: () => { setActiveId(workspace.workspaceId); setScreen('workspace'); setQuery('') },
              }, h('b', null, workspace.title), h('small', null, t('sessionCount', count)))
            }),
            workspaces.length === 0 ? h('div', { className: 'fl-muted' }, t('noSessions')) : null),
          notice.length > 0 ? h('div', { className: 'fl-notice' }, notice) : null)
      }

      const renameWorkspace = () => {
        if (active === undefined) return
        const next = window.prompt(t('renamePrompt'), active.title)
        if (next === null) return
        const trimmed = next.trim()
        if (trimmed.length === 0 || trimmed === active.title) return
        run(t('rename'), () => actions.renameWorkspace(active.workspaceId, trimmed))
      }

      return h('div', { className: 'fl-browser' },
        h(Styles),
        navLinks(false),
        h('div', { className: 'fl-head' },
          h('span', null, t('sessionsTitle')),
          h('span', { className: 'fl-head-tools' },
            h('span', null, String(live.length)),
            h('button', { type: 'button', className: 'fl-mini', title: t('renameWorkspace'), onClick: renameWorkspace }, '✎'))),
        h('label', { className: 'fl-search' },
          h('input', {
            type: 'search',
            value: query,
            placeholder: t('searchWorkspace'),
            'aria-label': t('searchWorkspace'),
            onChange: (event) => setQuery(event.target.value),
          })),
        h('div', { className: 'fl-scroll' },
          list.length === 0
            ? h('div', { className: 'fl-muted' }, needle.length > 0 ? t('searchEmpty') : t('noWorkspaceSessions'))
            : visibleList,
          overflow
            ? h('button', {
              type: 'button',
              className: 'fl-more',
              onClick: () => setExpandedList(!expandedList),
            }, expandedList ? t('collapseList') : t('expandRest', list.length - LIST_LIMIT))
            : null,
          archivedRows.length > 0
            ? h('div', { className: 'fl-archived' },
              h('button', {
                type: 'button',
                className: 'fl-cat',
                'aria-pressed': showArchived ? 'true' : 'false',
                onClick: () => setShowArchived(!showArchived),
              },
                h('b', null, t('archivedSection')),
                h('small', null, String(archivedRows.length))),
              showArchived ? archivedRows.map((id) => row(id, undefined, 0, true)) : null)
            : null),
        notice.length > 0 ? h('div', { className: 'fl-notice' }, notice) : null)
    }

    /** Draw the design's connector arrows between flow columns. */
    function useArrows(containerRef, pairs, signature) {
      const frame = useRef(0)
      const draw = useCallback(() => {
        const box = containerRef.current
        if (box === null) return
        const canvas = box.querySelector('canvas.fl-arrow-canvas')
        if (canvas === null) return
        const pen = canvas.getContext('2d')
        if (pen === null) return
        const bounds = box.getBoundingClientRect()
        if (bounds.width === 0 || bounds.height === 0) return
        const ratio = Math.min(2, window.devicePixelRatio || 1)
        const width = Math.round(bounds.width * ratio)
        const height = Math.round(bounds.height * ratio)
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width
          canvas.height = height
        }
        pen.setTransform(ratio, 0, 0, ratio, 0, 0)
        pen.clearRect(0, 0, bounds.width, bounds.height)
        const styles = getComputedStyle(canvas)
        for (const [fromId, toId, active] of pairs) {
          const from = box.querySelector(`[data-wire-node="${fromId}"]`)
          const to = box.querySelector(`[data-wire-node="${toId}"]`)
          if (from === null || to === null) continue
          const a = from.getBoundingClientRect()
          const b = to.getBoundingClientRect()
          const x1 = a.right - bounds.left
          const y1 = a.top + a.height / 2 - bounds.top
          const x2 = b.left - bounds.left - 3
          const y2 = b.top + b.height / 2 - bounds.top
          const mid = (x1 + x2) / 2
          pen.strokeStyle = active ? styles.borderTopColor : styles.color
          pen.lineWidth = active ? 1.6 : 1
          pen.beginPath()
          pen.moveTo(x1, y1)
          pen.bezierCurveTo(mid, y1, mid, y2, x2, y2)
          pen.moveTo(x2 - 5, y2 - 3)
          pen.lineTo(x2, y2)
          pen.lineTo(x2 - 5, y2 + 3)
          pen.stroke()
        }
      }, [containerRef, pairs])
      useEffect(() => {
        const box = containerRef.current
        if (box === null) return undefined
        const schedule = () => {
          cancelAnimationFrame(frame.current)
          frame.current = requestAnimationFrame(draw)
        }
        schedule()
        const observer = new ResizeObserver(schedule)
        observer.observe(box)
        window.addEventListener('resize', schedule)
        return () => {
          cancelAnimationFrame(frame.current)
          observer.disconnect()
          window.removeEventListener('resize', schedule)
        }
      }, [draw, containerRef, signature])
    }

    /**
     * The design's main column: the all-workspaces card grid and the
     * 工作区 → 分类 → 会话卡片 flow. DSH offers no main-pane page seat, so this
     * renders through shell.overlay, pinned to the main column's own box.
     */
    function WorkspacePages(props) {
      const { dict } = props
      const useSessions = typeof props.useSessions === 'function' ? props.useSessions : useEmptySessions
      const useWorkspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : useEmptyWorkspaces
      const actions = props.actions ?? {}
      const sessions = useSessions((state) => state.byId)
      const workspaceState = useWorkspaces((state) => state)
      const state = useNav()
      const t = useCallback((key, ...args) => {
        const value = dict[key]
        if (typeof value === 'function') return value(...args)
        return value ?? key
      }, [dict])
      const [frame, setFrame] = useState(undefined)
      const flowRef = useRef(null)

      // The main column is everything right of the sidebar. Neither
      // [data-slot="main"] nor [data-slot="sidebar"] has a usable box, so the
      // column edge is derived from this plugin's own sidebar content by
      // widening to the outermost ancestor that is still narrower than half the
      // window.
      useEffect(() => {
        const columnRight = () => {
          const anchor = document.querySelector('.fl-browser')
          if (anchor === null) return 0
          const limit = window.innerWidth * 0.5
          let edge = 0
          let node = anchor
          while (node !== null && node !== document.body) {
            const box = node.getBoundingClientRect()
            if (box.width > 0 && box.width < limit) edge = Math.round(box.right)
            node = node.parentElement
          }
          return edge
        }
        const measure = () => {
          const left = columnRight()
          const next = {
            x: left,
            y: 0,
            w: Math.max(0, Math.round(window.innerWidth - left)),
            h: Math.round(window.innerHeight),
          }
          setFrame((current) => current !== undefined && current.x === next.x && current.y === next.y && current.w === next.w && current.h === next.h ? current : next)
        }
        measure()
        const observer = new ResizeObserver(measure)
        const anchor = document.querySelector('.fl-browser')
        if (anchor !== null) observer.observe(anchor)
        window.addEventListener('resize', measure)
        return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
      }, [])

      const workspaces = workspaceState?.items ?? EMPTY_LIST
      const archived = useMemo(() => new Set(workspaceState?.archivedSessionIds ?? []), [workspaceState])
      const liveOf = (workspace) => workspace.sessionIds.filter((id) => !archived.has(id) && sessions[id] !== undefined)
      const active = workspaces.find((workspace) => workspace.workspaceId === state.workspaceId)
      const live = active === undefined ? [] : liveOf(active)
      const groups = groupWorkspace(sessions, live)
      const childrenOf = indexChildren(sessions)
      const needle = (state.query ?? '').trim().toLowerCase()
      const matches = (id) => `${titleOf(sessions[id], t)} ${id}`.toLowerCase().includes(needle)

      const categorySessions = needle.length > 0
        ? live.filter(matches)
        : state.category === 'fleet'
          ? groups.fleets.flatMap((fleet) => [fleet.rootId, ...fleet.kids, ...fleet.kids.flatMap((kid) => childrenOf.get(kid) ?? [])]).filter((id) => live.includes(id))
          : groups.regular

      // Memoized so the connector effect does not resubscribe on every render.
      const pairs = useMemo(() => {
        if (active === undefined || needle.length > 0) return EMPTY_LIST
        return [
          ['workspace', 'cat:regular', state.category === 'regular'],
          ['workspace', 'cat:fleet', state.category === 'fleet'],
          [`cat:${state.category}`, 'results', true],
        ]
      }, [active, needle.length, state.category])
      useArrows(flowRef, pairs, active === undefined ? '' : `${active.workspaceId}#${state.category}#${needle}#${categorySessions.length}`)

      if (!state.visible || frame === undefined) return null

      const open = (id) => {
        try { actions.openSession(id) } catch (error) { console.warn('fleet: openSession failed', error) }
        setNav({ screen: 'session', visible: false })
      }

      const overlay = (children) => h('div', {
        className: 'fl-overlay',
        style: { left: `${frame.x}px`, top: `${frame.y}px`, width: `${frame.w}px`, height: `${frame.h}px` },
      }, h(Styles), children)

      if (state.screen === 'overview') {
        return overlay(h('div', { className: 'fl-page' },
          h('h1', null, t('allWorkspaces')),
          h('div', { className: 'fl-page-sub' }, t('workspaceHint')),
          h('div', { className: 'fl-cardgrid' },
            workspaces.map((workspace) => {
              const count = liveOf(workspace).length
              return h('button', {
                key: workspace.workspaceId,
                type: 'button',
                className: 'fl-card',
                title: workspace.path,
                onClick: () => setNav({ screen: 'workspace', workspaceId: workspace.workspaceId, category: 'regular', query: '', visible: true }),
              },
                h('b', null, workspace.title),
                h('small', null, t('sessionCount', count)))
            }))))
      }

      return overlay(h('div', { className: 'fl-page' },
        h('div', { className: 'fl-page-head' },
          h('div', null,
            h('h1', null, active === undefined ? t('wsTitle') : active.title),
            h('div', { className: 'fl-page-sub' }, active === undefined ? '' : active.path)),
          h('label', { className: 'fl-search fl-search-wide' },
            h('input', {
              type: 'search',
              value: state.query ?? '',
              placeholder: t('searchWorkspace'),
              'aria-label': t('searchWorkspace'),
              onChange: (event) => setNav({ query: event.target.value }),
            }))),
        h('div', { className: 'fl-flow', ref: flowRef },
          h('canvas', { className: 'fl-arrow-canvas', 'aria-hidden': 'true' }),
          h('div', { className: 'fl-col' },
            h('span', { className: 'fl-col-label' }, t('colWorkspace')),
            h('div', { className: 'fl-node', 'data-wire-node': 'workspace' }, h('b', null, active?.title ?? t('none')))),
          h('div', { className: 'fl-col' },
            h('span', { className: 'fl-col-label' }, t('colCategory')),
            h('button', {
              type: 'button',
              className: 'fl-node fl-node-btn',
              'data-wire-node': 'cat:regular',
              'aria-pressed': state.category === 'regular' ? 'true' : 'false',
              onClick: () => setNav({ category: 'regular', query: '' }),
            }, h('b', null, t('regular')), h('small', null, t('sessionCount', groups.regular.length))),
            h('button', {
              type: 'button',
              className: 'fl-node fl-node-btn',
              'data-wire-node': 'cat:fleet',
              'aria-pressed': state.category === 'fleet' ? 'true' : 'false',
              onClick: () => setNav({ category: 'fleet', query: '' }),
            }, h('b', null, t('fleetCategory')), h('small', null, t('sessionCount', groups.fleets.length)))),
          h('div', { className: 'fl-col' },
            h('span', { className: 'fl-col-label' }, needle.length > 0 ? t('searchResult') : state.category === 'fleet' ? t('fleetCategory') : t('regular')),
            h('div', { className: 'fl-results', 'data-wire-node': 'results' },
              categorySessions.length === 0
                ? h('div', { className: 'fl-muted' }, needle.length > 0 ? t('searchEmpty') : t('noWorkspaceSessions'))
                : categorySessions.map((id) => {
                  const summary = sessions[id] ?? {}
                  const parent = summary.parentId === undefined ? undefined : sessions[summary.parentId]
                  const kids = childrenOf.get(id) ?? []
                  return h('button', {
                    key: id,
                    type: 'button',
                    className: 'fl-result-card',
                    onClick: () => open(id),
                    title: id,
                  },
                    h('b', null, titleOf(sessions[id], t)),
                    h('span', { className: 'fl-result-meta' },
                      h('span', null, kids.length > 0 ? t('fleetSummary', kids.length) : parent === undefined ? '' : t('childOf', titleOf(parent, t))),
                      h('span', null, formatAgo(summary.updatedAt, t))),
                    h('span', { className: 'fl-result-meta' },
                      h(Status, { status: statusOf(sessions, id) }),
                      h('span', { className: 'fleet-mono' }, id)))
                }))))
      ))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), `${NS}: dictionaries`)
        /** Resolve one dictionary for the mounted locale; Chinese is the default. */
        const pickDict = () => {
          let locale = ''
          try {
            const snapshot = ctx.locale.getLocale()
            const raw = typeof snapshot === 'string' ? snapshot : (snapshot?.locale ?? snapshot?.id ?? '')
            locale = String(raw)
          } catch { locale = '' }
          return locale.toLowerCase().startsWith('en') ? DICT.en : DICT.zh
        }
        /**
         * The browser replacement owns every action the shipped one offered,
         * rebuilt on the public Client services instead of the shipped
         * component's private props. Pin and drag-reorder have no public face
         * and stay out.
         */
        const makeActions = () => ({
          openSession: (id) => {
            try { ctx.get('uiWorkspace')?.openSession(id) } catch (error) { console.warn('fleet: openSession failed', error) }
          },
          archiveSession: async (id) => {
            const workspaces = ctx.get('workspaces')
            if (workspaces === undefined) throw new Error('workspaces service unavailable')
            await workspaces.archiveSession(id)
          },
          unarchiveSession: async (id) => {
            const workspaces = ctx.get('workspaces')
            if (workspaces === undefined) throw new Error('workspaces service unavailable')
            await workspaces.unarchiveSession(id)
          },
          renameSession: async (id, title) => {
            const sessions = ctx.get('sessions')
            if (sessions === undefined) throw new Error('sessions service unavailable')
            await sessions.using(id, { source: 'workspaceOperation' }, (reference) => reference.binding.session.rename(title))
          },
          renameWorkspace: async (id, title) => {
            const workspaces = ctx.get('workspaces')
            if (workspaces === undefined) throw new Error('workspaces service unavailable')
            await workspaces.rename(id, title)
          },
          createWorkspace: async () => {
            const uiWorkspace = ctx.get('uiWorkspace')
            const workspaces = ctx.get('workspaces')
            if (uiWorkspace === undefined || workspaces === undefined) throw new Error('workspace services unavailable')
            const path = await uiWorkspace.pickDirectory()
            if (path === null || path === undefined || String(path).length === 0) return undefined
            return workspaces.create({ path })
          },
        })
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: VIEW_ID,
          order: 20,
          label: () => pickDict().view,
          inject: (sessionId) => ({ sessionId, dict: pickDict() }),
        }, FleetMapView))
      },
    }
  },
})
