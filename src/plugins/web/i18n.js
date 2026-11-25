/**
 * 轻量 i18n：只覆盖外壳/导航/设置与插件页的固定文案。
 * 不引入构建步骤；app.js 通过 window.MHI18N 读取，语言存 localStorage。
 */
(function (root) {
  const DICT = {
    zh: {
      'app.title': 'mini-harness',
      'nav.chat': '对话',
      'nav.graph': '任务图',
      'nav.runs': '运行视图',
      'nav.editor': 'Agent',
      'nav.settings': '设置',
      'nav.plugins': '插件',
      'nav.memory': '记忆',
      'sidebar.settings': '⚙ 设置',
      'sidebar.plugins': '🧩 插件',
      'settings.title': '设置',
      'settings.subtitle': '改完保存会重启 agent 服务；工作区里的会话与账本都不会丢。',
      'settings.language': '界面语言',
      'settings.languageHint': '切换后刷新页面生效',
      'settings.workspace': '工作区',
      'settings.model': '模型',
      'settings.agent': 'Agent',
      'settings.update': '更新',
      'settings.about': '关于',
      'snapshots.title': '文件快照',
      'snapshots.subtitle': '每次 write/edit/apply_patch 前自动保存；可查看差异并一键恢复。',
      'snapshots.compare': '对比',
      'snapshots.restore': '恢复',
      'snapshots.empty': '这个会话还没有文件快照。',
      'snapshots.noSession': '先打开一个会话再查看它产生的快照。',
      'plugins.title': '插件',
      'plugins.subtitle': '照 DSH 的插件开关：启用/禁用会写工作区 .harness/plugins.json，重启服务后生效。',
      'plugins.reload': '热重载',
      'plugins.config': '配置',
      'plugins.commands': '插件命令',
      'plugins.run': '运行',
      'plugins.edit': '编辑',
      'plugins.uninstall': '卸载',
    },
    en: {
      'app.title': 'mini-harness',
      'nav.chat': 'Chat',
      'nav.graph': 'Task graph',
      'nav.runs': 'Runs',
      'nav.editor': 'Agent',
      'nav.settings': 'Settings',
      'nav.plugins': 'Plugins',
      'nav.memory': 'Memory',
      'sidebar.settings': '⚙ Settings',
      'sidebar.plugins': '🧩 Plugins',
      'settings.title': 'Settings',
      'settings.subtitle': 'Saving restarts the agent service; sessions and ledgers in the workspace are kept.',
      'settings.language': 'Language',
      'settings.languageHint': 'Reload the page after switching',
      'settings.workspace': 'Workspace',
      'settings.model': 'Model',
      'settings.agent': 'Agent',
      'settings.update': 'Updates',
      'settings.about': 'About',
      'snapshots.title': 'File snapshots',
      'snapshots.subtitle': 'Captured before every write/edit/apply_patch; inspect the diff and restore in one click.',
      'snapshots.compare': 'Diff',
      'snapshots.restore': 'Restore',
      'snapshots.empty': 'No file snapshots in this session yet.',
      'snapshots.noSession': 'Open a session to see its snapshots.',
      'plugins.title': 'Plugins',
      'plugins.subtitle': 'Toggle plugins like DSH: changes are written to .harness/plugins.json and take effect after restart.',
      'plugins.reload': 'Reload',
      'plugins.config': 'Config',
      'plugins.commands': 'Plugin commands',
      'plugins.run': 'Run',
      'plugins.edit': 'Edit',
      'plugins.uninstall': 'Uninstall',
    },
  };

  function lang() {
    try {
      const stored = root.localStorage && root.localStorage.getItem('lang');
      return stored === 'en' ? 'en' : 'zh';
    } catch {
      return 'zh';
    }
  }

  function translate(language, key, fallback) {
    const dict = DICT[language] || DICT.zh;
    return dict[key] === undefined ? (fallback === undefined ? key : fallback) : dict[key];
  }

  function setLang(next) {
    const value = next === 'en' ? 'en' : 'zh';
    try {
      root.localStorage && root.localStorage.setItem('lang', value);
    } catch {
      // 隐私模式下写不了 localStorage，页面仍可切换
    }
    if (root.document && root.document.documentElement) root.document.documentElement.lang = value === 'en' ? 'en' : 'zh-CN';
    return value;
  }

  root.MHI18N = { DICT, lang, translate, setLang };
})(typeof window !== 'undefined' ? window : globalThis);
