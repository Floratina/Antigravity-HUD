#!/usr/bin/env node
/**
 * devtools/generate-i18n-catalog.mjs
 *
 * Generates and incrementally updates `devtools/i18n-catalog.json` with
 * Chinese UI locations (`location`) and human-readable context notes (`context`)
 * for every entry in `core/i18n.json`, plus structured metadata for contextual
 * disambiguation & dynamic regex rules in `core/runtime/60-i18n-engine.js`.
 *
 * Idempotent: preserves manual user edits (`edited: true`), saved `lastTranslation`
 * backups for skipped entries, and live CDP-discovered strings (`discovered`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const I18N_PATH = path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-CN.json');
const CATALOG_PATH = path.join(ROOT_DIR, 'devtools', 'i18n-catalog.json');

// Exact hand-crafted metadata for high-frequency, ambiguous, or special contextual keys
const EXACT_META = {
  'New Conversation': { location: '侧边栏与对话列表', context: '侧边栏顶部主操作按钮文案，点击开启新对话', uiRole: '按钮' },
  'Conversation History': { location: '侧边栏与对话列表', context: '侧边栏历史对话分组标题或历史记录入口', uiRole: '分组标题' },
  'Pinned Conversations': { location: '侧边栏与对话列表', context: '侧边栏已置顶对话分组标题', uiRole: '分组标题' },
  'Idle Conversations': { location: '侧边栏与对话列表', context: '按状态分组时，侧边栏中空闲对话的折叠分组标题', uiRole: '分组标题' },
  'Automations': { location: '自动化任务与日程', context: '侧边栏导航项，打开定时自动化任务管理页', uiRole: '导航项' },
  'Customizations': { location: '自定义、插件与市场', context: '侧边栏导航项，打开技能、规则、插件与 MCP 自定义管理页', uiRole: '导航项' },
  'Projects': { location: '项目管理与工作区', context: '侧边栏导航项，管理本地与远程项目工作区', uiRole: '导航项' },
  'CLI Project': { location: '项目管理与工作区', context: '通过命令行（CLI）关联启动的特殊项目标识', uiRole: '标签' },
  'No conversations yet': { location: '侧边栏与对话列表', context: '侧边栏对话列表为空时的占位提示文案', uiRole: '空状态' },
  'Settings': { location: '系统设置 · 常规与外观', context: '侧边栏底部设置入口按钮或设置弹窗标题', uiRole: '导航 / 标题' },
  'Open IDE': { location: '项目管理与工作区', context: '在外部编辑器/IDE 中打开当前工作区的操作按钮', uiRole: '按钮' },
  'Load older messages': { location: '对话工作区与工具栏', context: '长对话顶部按钮，点击分页加载更早的历史消息', uiRole: '按钮' },
  'Conversation Log': { location: '对话工作区与工具栏', context: '查看当前会话详细执行日志的标签或面板标题', uiRole: '面板标题' },
  'Overview': { location: '蜂群、子代理与后台任务', context: '右侧辅助面板或蜂群（Swarm）界面的概览标签页', uiRole: '标签页' },
  'Review': { location: '代码审查、Diff 与文件变更', context: '右侧辅助面板中的代码审查（Review）标签页标题', uiRole: '标签页' },
  'Subagents': { location: '蜂群、子代理与后台任务', context: '右侧辅助面板或设置中的子代理列表标题', uiRole: '标签页 / 标题' },
  'Background Tasks': { location: '蜂群、子代理与后台任务', context: '查看当前与跨会话运行的后台任务面板标题', uiRole: '面板标题' },
  'Artifacts': { location: '代码审查、Diff 与文件变更', context: '展示本次对话生成的计划书、报告等构建产物（Artifact）列表标题', uiRole: '标签页 / 标题' },
  'Files Changed': { location: '代码审查、Diff 与文件变更', context: '展示本对话已修改文件列表的标签或标题', uiRole: '标签页 / 标题' },
  'Terminals': { location: '终端与命令执行', context: '查看智能体开启的终端会话面板标签', uiRole: '标签页 / 标题' },
  'Proceed': { location: '通用按钮、状态与弹窗', context: '计划审阅卡片或敏感操作确认栏中的主确认按钮', uiRole: '按钮' },
  'Cancel': { location: '通用按钮、状态与弹窗', context: '弹窗与内联编辑器的取消按钮（注意：引擎会跳过 aria-label="Cancel" 以避免破坏权限编辑器失焦判断）', uiRole: '按钮' },
  'Plan': { location: '对话工作区与工具栏', context: '多义词：常规场景译为“计划”，但在设置/帐户弹窗（[role="dialog"]）中会由引擎自动消歧译为“订阅方案”', uiRole: '多义词 / 上下文消歧' },
  'Default': { location: '系统设置 · 权限与安全', context: '多义词：常规译为“默认”；在全局默认标签处自动译为“全局默认”；在权限预设选项处自动译为“敏感确认”', uiRole: '多义词 / 上下文消歧' },
  'View': { location: '通用按钮、状态与弹窗', context: '多义词：菜单栏中译为“视图”；独立普通按钮中由引擎自动消歧译为“查看”', uiRole: '多义词 / 上下文消歧' },
  'Type': { location: '对话工作区与工具栏', context: '多义词：常规译为“类型”；在斜杠指令引导语（如 Type /plan and select）中自动消歧译为“键入”', uiRole: '多义词 / 上下文消歧' },
  'Actions': { location: '对话工作区与工具栏', context: '多义词：常规译为“操作”；在输入框“+”上下文弹出菜单中自动消歧译为“快捷指令”', uiRole: '多义词 / 上下文消歧' },
  'Machine': { location: '远程控制、SSH 与 WSL', context: '多义词：常规译为“整机”；在云端运行环境行旁自动消歧译为“运行主机”', uiRole: '多义词 / 上下文消歧' },
  'Blocked': { location: '侧边栏与对话列表', context: '多义词：在对话侧边栏状态分组译为“已受阻”；在权限/受限破坏性标签处自动消歧译为“已受限”', uiRole: '多义词 / 上下文消歧' },
  'Worktree': { location: 'Worktree、分支与 Git', context: 'Git Worktree 专业术语，默认保留英文原文不翻译', uiRole: '术语' },
  'Turbo': { location: '系统设置 · 权限与安全', context: '权限预设档位名称：无限制自动执行命令模式', uiRole: '选项名称' },
  'Auto': { location: '系统设置 · 权限与安全', context: '权限预设或模型模式选项：由系统自动判断是否需要确认', uiRole: '选项名称' },
  'Strict': { location: '系统设置 · 权限与安全', context: '权限预设档位名称：每项命令均需人工确认', uiRole: '选项名称' },
  'when working in this project.': { location: '系统设置 · 权限与安全', context: '权限说明拼接句片段（紧跟“全局权限”之后）', uiRole: '拼接片段' },
  'to be installed.': { location: '自定义、插件与市场', context: '插件安装提示拼接句尾部片段', uiRole: '拼接片段' },
  'Started from': { location: '支线提问（旁路）', context: '支线提问顶部来源说明前缀（后接被引用内容）', uiRole: '前缀文案' },
  'Started during': { location: '支线提问（旁路）', context: '支线提问顶部时间来源说明前缀', uiRole: '前缀文案' },
};

// Domain classification rules evaluated in priority order
const CATEGORY_RULES = [
  {
    location: '支线提问（旁路）',
    re: /\b(side question|promote to conversation|insert into main conversation|battle mode|started (from|during) the (main|subagent))\b/i
  },
  {
    location: '蜂群、子代理与后台任务',
    re: /\b(swarm|subagent|narrator|board post|channel|the team|coordinator|background task|background process|switch roles|main agent|roster|waiting for subagent)\b/i
  },
  {
    location: 'Worktree、分支与 Git',
    re: /\b(worktree|branch|branches|git\b|commit|untracked|unstaged|staged|checkout|pull request|rebase|cherry-pick|merge conflict|stash|repository|repositories|repo\b)\b/i
  },
  {
    location: '系统设置 · 语音与听写',
    re: /\b(voice|microphone|dictation|transcrib|call recording|audio|speak|loud|volume|gemini live|recording session|mute)\b/i
  },
  {
    location: '系统设置 · 内置浏览器与数据',
    re: /\b(browser|cookie|browsing data|visited urls|address bar|site allowlist|site data|javascript execution|actuation|screenshot|url\b|go back|go forward|reload page|open links|console logs|page zoom|incognito|cdp)\b/i
  },
  {
    location: '系统设置 · 快捷键',
    re: /\b(shortcut|keybinding|chord|press keys|cancel recording|keyboard|⌃|⌘|⌥|⇧|ctrl\+|shift\+|cmd\+|alt\+|hotkey)\b/i
  },
  {
    location: '系统设置 · 模型与配额',
    re: /\b(model|orchestrator|executor model|quota|credit|overage|weekly limit|five hour|5-hour|best-of-n|thinking|effort|token usage|gemini|claude|gpt|reasoning|context window|auto-triggered|survey)\b/i
  },
  {
    location: '系统设置 · 权限与安全',
    re: /\b(permission|sandbox|allowlist|denylist|deny|approval|approve|sensitive operation|strict mode|turbo|auto execution|outside of folders|outside the current workspace|non-workspace|security preset|access grant|access rule|network access|file access|tool permission|github permission|organization policy|always proceed|request review|require review|prompt injection|restricted|unsafe)\b/i
  },
  {
    location: '自定义、插件与市场',
    re: /\b(plugin|marketplace|skill|mcp\b|bundle|hook|customization|sidecar|install|uninstall|extension|installed separately|add anyway|enable the plugin|browse the marketplace|demoted|excluded|handler)\b/i
  },
  {
    location: '自动化任务与日程',
    re: /\b(automation|scheduled|schedule|cron|every day|every week|every month|every hour|on each run|recurring|trigger rate|expiring soon)\b/i
  },
  {
    location: '远程控制、SSH 与 WSL',
    re: /\b(remote|ssh|wsl|virtual machine|this computer|another device|host|cloud environment|disconnect from|pairing|qr code|local network|daemon|desktop app|restarting the desktop)\b/i
  },
  {
    location: '账户、登录与套餐',
    re: /\b(account|sign in|sign out|signed-in|log in|log back in|authenticate|authorization code|credential|subscription|billing|plan\b|google account|verification|oauth|profile)\b/i
  },
  {
    location: '代码审查、Diff 与文件变更',
    re: /\b(diff\b|review|artifact|file change|files changed|binary file|code preview|comment|line \d|revert|patch|hunk|inline comment|compare then and now|in review|markdown|table options|wrap lines|split view|unified)\b/i
  },
  {
    location: '终端与命令执行',
    re: /\b(terminal|shell|setup script|setup routine|command setup|exited with code|kill process|run command|stdout|stderr|working directory|env\b|environment variable)\b/i
  },
  {
    location: '项目管理与工作区',
    re: /\b(project|workspace|folder|directory|open ide|vs code|ide workspace|absolute path|navigate folders|file tree|add folder|collapse all folders)\b/i
  },
  {
    location: '侧边栏与对话列表',
    re: /\b(conversation|sidebar|pinned|archive|unarchive|fork|group|mark all as read|unread|recent|history|search conversations|remove from history|remove from recent|back to home|rename)\b/i
  },
  {
    location: '系统设置 · 常规与外观',
    re: /\b(setting|appearance|theme|light theme|dark theme|contrast|font|background|foreground|accent|width|narrow|wide|prevent sleep|menu bar|notification|screen reader|system ui|mobile|experimental|early-stage|developer|general|application|verbose|fit mode|auxiliary pane|layout|zoom|window|display|compact|density)\b/i
  },
  {
    location: '对话工作区与工具栏',
    re: /\b(prompt|queued message|follow-up|interrupt|continue response|response action|regenerate|copy link|edit message|send immediately|mention|add context|slash command|feedback|bug report|feature request|reproduce the issue|attachment|upload|paste|drag|drop|composer|input|chat|message|turn|agent)\b/i
  }
];

// Positional fallback based on observed thematic regions in core/i18n.json
function fallbackLocationByIndex(idx) {
  if (idx < 42) return '侧边栏与对话列表';
  if (idx < 170) return '系统设置 · 常规与外观';
  if (idx < 260) return '系统设置 · 语音与听写';
  if (idx < 450) return '系统设置 · 权限与安全';
  if (idx < 600) return '对话工作区与工具栏';
  if (idx < 780) return '项目管理与工作区';
  if (idx < 860) return '系统设置 · 内置浏览器与数据';
  if (idx < 1030) return '对话工作区与工具栏';
  if (idx < 1210) return '系统设置 · 快捷键';
  if (idx < 1320) return '自动化任务与日程';
  if (idx < 1440) return '自定义、插件与市场';
  if (idx < 1570) return '蜂群、子代理与后台任务';
  if (idx < 1660) return 'Worktree、分支与 Git';
  if (idx < 1760) return '远程控制、SSH 与 WSL';
  return '通用按钮、状态与弹窗';
}

export function classifyLocation(key, zhVal, idx = 9999) {
  if (EXACT_META[key]) return EXACT_META[key].location;
  const hay = `${key} ${zhVal || ''}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(hay)) return rule.location;
  }
  return idx < 2500 ? fallbackLocationByIndex(idx) : '对话工作区与工具栏';
}

export function detectUiRoleAndContext(key, zhVal, location) {
  if (EXACT_META[key]) {
    return { uiRole: EXACT_META[key].uiRole, context: EXACT_META[key].context };
  }

  const k = key.trim();
  const wordCount = k.split(/\s+/).filter(Boolean).length;
  const endsWithEllipsis = /(\.\.\.|…)$/.test(k);
  const endsWithQuestion = /\?$/.test(k);
  const endsWithPeriod = /\.$/.test(k);
  const hasShortcut = /\((?:Ctrl|Cmd|Shift|Alt|⌘|⌃|⌥|⇧)[^)]+\)/.test(k);

  // 1. Placeholders / Search prompts
  if (endsWithEllipsis && /^(Search|Type|Enter|Filter|Find|Ask|Add|Choose|Select|Write|Describe|\(Optional\))/i.test(k)) {
    return {
      uiRole: '输入框占位符',
      context: `位于「${location}」的输入框占位提示（placeholder），引导用户输入或检索内容`
    };
  }

  // 2. Loading / In-progress indicators
  if (endsWithEllipsis && /^(Loading|Saving|Deleting|Checking|Getting|Refreshing|Launching|Connecting|Downloading|Uploading|Installing|Updating|Preparing|Syncing|Starting|Stopping|Creating|Removing|Clearing|Fetching|Scanning|Validating|Building|Waiting)/i.test(k)) {
    return {
      uiRole: '加载 / 进度状态',
      context: `位于「${location}」的操作进行中提示文案，任务完成后自动消失或切换`
    };
  }

  // 3. Questions / Confirmation dialogs
  if (endsWithQuestion) {
    return {
      uiRole: '确认提问 / 引导',
      context: `位于「${location}」的弹窗确认标题、调研问题或交互询问文案`
    };
  }

  // 4. Error / failure / restriction alerts
  if (/^(Failed to|Could not|Couldn't|Cannot|Can't|Unable to|Error:|Invalid|Unknown|Validation|Timeout|Timed out|Access restricted|Microphone problem|Voice dictation unavailable)/i.test(k) || /\b(failed|timed out|unavailable|not supported|already exists|already in use|cannot be undone|can't undo)\b/i.test(k)) {
    return {
      uiRole: '错误 / 警告提示',
      context: `位于「${location}」的异常报错、限制说明或不可逆操作提醒文案`
    };
  }

  // 5. Empty states
  if (/^(No |Empty |Nothing |None |Not set\b|Yet to )/i.test(k) || /\b(yet\.?|available\.?|found\.?|selected\.?|recorded\.?|open\.?)$/i.test(k) && /^No /i.test(k)) {
    return {
      uiRole: '空状态提示',
      context: `位于「${location}」的空列表或未配置状态占位说明`
    };
  }

  // 6. Action item with keyboard shortcut
  if (hasShortcut) {
    return {
      uiRole: '快捷键操作项',
      context: `位于「${location}」的菜单项或悬浮提示，附带键盘快捷键标注`
    };
  }

  // 7. Full explanatory sentence (settings description / tooltip / notice)
  if (wordCount >= 7 || (endsWithPeriod && wordCount >= 5)) {
    if (/^(Configure|Controls|Choose|Allow|Enable|When |Creates |Opens |Enforce|Determines|Specifies|Sets |Manage |Defines |Shows |Hides |Prevents |Keeps )/i.test(k)) {
      return {
        uiRole: '设置说明文字',
        context: `位于「${location}」的功能开关或选项下方说明文字，解释开启或修改后的行为`
      };
    }
    return {
      uiRole: '提示说明文案',
      context: `位于「${location}」的界面说明、引导提示或弹窗正文文案`
    };
  }

  // 8. Imperative action buttons / menu items
  if (/^(Add|Remove|Delete|Edit|Create|Open|Close|Copy|Save|Reset|Clear|Refresh|Reload|Retry|Cancel|Submit|Apply|Confirm|Enable|Disable|Toggle|Show|Hide|Expand|Collapse|Move|Rename|Switch|Start|Stop|Run|Pause|Resume|Install|Uninstall|Update|Download|Upload|Export|Import|Share|Sign |Log |Connect|Disconnect|Authenticate|Approve|Reject|Allow|Deny|Promote|Archive|Unarchive|Pin|Unpin|Fork|Mark |Revert|Compare|Insert|Interrupt|Continue|Back |Go |View |Browse|Manage|Review|Select|Pick|Change|Set |Use |Keep |Send |Queue|See |\+ )/i.test(k)) {
    return {
      uiRole: '按钮 / 菜单项',
      context: `位于「${location}」的操作按钮、右键菜单或下拉选项文案`
    };
  }

  // 9. Past-tense status / toast notifications
  if (/^(Saved|Deleted|Cleared|Copied|Created|Updated|Added|Removed|Installed|Uninstalled|Enabled|Disabled|Connected|Disconnected|Completed|Canceled|Cancelled|Forked|Archived|Pinned|Started|Stopped|Finished|Failed|Running|Pending|Paused|Queued|Waiting|In review)\b/i.test(k)) {
    return {
      uiRole: '状态标签 / 反馈',
      context: `位于「${location}」的状态标签或操作完成后的轻提示（Toast）文案`
    };
  }

  // 10. Short noun phrases (headers, setting labels, tabs)
  if (wordCount <= 4) {
    return {
      uiRole: '标题 / 标签',
      context: `位于「${location}」的界面标题、设置项名称、标签页或选项文案`
    };
  }

  return {
    uiRole: '界面文案',
    context: `位于「${location}」的界面展示文本或辅助提示文案`
  };
}

// Structured catalog of contextual disambiguation & dynamic regex rules in core/runtime/60-i18n-engine.js
const DYNAMIC_RULES = [
  // Contextual disambiguation rules
  {
    id: 'ctx-plan',
    kind: 'contextual',
    sourceKey: 'Plan',
    pattern: 'Plan（处于 [role="dialog"] 弹窗内）',
    exampleEn: 'Plan',
    exampleZh: '订阅方案（常规场景：计划）',
    location: '账户、登录与套餐',
    context: '60-i18n-engine.js 上下文消歧：常规处译为“计划”，处于弹窗内时改译为“订阅方案”'
  },
  {
    id: 'ctx-default-tag',
    kind: 'contextual',
    sourceKey: 'Default',
    pattern: 'Default（处于 permissions-default-tag 或权限预设选项）',
    exampleEn: 'Default',
    exampleZh: '全局默认 / 敏感确认（常规：默认）',
    location: '系统设置 · 权限与安全',
    context: '60-i18n-engine.js 上下文消歧：权限默认标签处译为“全局默认”，权限预设菜单处译为“敏感确认”'
  },
  {
    id: 'ctx-view-btn',
    kind: 'contextual',
    sourceKey: 'View',
    pattern: 'View（普通独立按钮内）',
    exampleEn: 'View',
    exampleZh: '查看（菜单/标题栏场景：视图）',
    location: '通用按钮、状态与弹窗',
    context: '60-i18n-engine.js 上下文消歧：独立按钮内译为动词“查看”，菜单项中译为名词“视图”'
  },
  {
    id: 'ctx-type-slash',
    kind: 'contextual',
    sourceKey: 'Type',
    pattern: 'Type（相邻文案含 and select 或 /plan）',
    exampleEn: 'Type',
    exampleZh: '键入（常规场景：类型）',
    location: '对话工作区与工具栏',
    context: '60-i18n-engine.js 上下文消歧：斜杠指令提示语里译为动词“键入”'
  },
  {
    id: 'ctx-actions-popover',
    kind: 'contextual',
    sourceKey: 'Actions',
    pattern: 'Actions（处于输入框上下文菜单中）',
    exampleEn: 'Actions',
    exampleZh: '快捷指令（常规场景：操作）',
    location: '对话工作区与工具栏',
    context: '60-i18n-engine.js 上下文消歧：输入框添加上下文弹窗中译为“快捷指令”'
  },
  {
    id: 'ctx-machine-cloud',
    kind: 'contextual',
    sourceKey: 'Machine',
    pattern: 'Machine（处于云端环境配置行旁）',
    exampleEn: 'Machine',
    exampleZh: '运行主机（常规场景：整机）',
    location: '远程控制、SSH 与 WSL',
    context: '60-i18n-engine.js 上下文消歧：新建云端环境行旁译为“运行主机”'
  },
  {
    id: 'ctx-blocked-perm',
    kind: 'contextual',
    sourceKey: 'Blocked',
    pattern: 'Blocked（非对话侧边栏的破坏性/权限标签）',
    exampleEn: 'Blocked',
    exampleZh: '已受限（侧边栏对话分组：已受阻）',
    location: '系统设置 · 权限与安全',
    context: '60-i18n-engine.js 上下文消歧：权限受限徽章译为“已受限”，对话列表状态仍译为“已受阻”'
  },
  {
    id: 'ctx-when-working',
    kind: 'contextual',
    sourceKey: 'when working',
    pattern: 'when working / in this project / in this workspace（全局权限拼接句）',
    exampleEn: 'when working',
    exampleZh: '，适用于 / 当前项目 / 当前工作区',
    location: '系统设置 · 权限与安全',
    context: '60-i18n-engine.js 上下文消歧：当父节点包含 Global Permissions 时按中文语序拼接'
  },
  // Dynamic regex rules
  {
    id: 're-pct-left',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(\\d+(?:\\.\\d+)?)%\\s*left$',
    exampleEn: '85% left',
    exampleZh: '85% 剩余',
    location: '系统设置 · 模型与配额',
    context: '模型配额进度条旁的剩余百分比文案'
  },
  {
    id: 're-window-limit',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(\\d+)\\s*([smhd])\\s+limit(?:,\\s*resets in\\s+(.+))?$',
    exampleEn: '5h limit, resets in 2h 15m',
    exampleZh: '5 小时限额，2 小时 15 分钟后重置',
    location: '系统设置 · 模型与配额',
    context: '滚动时间窗口配额说明与重置倒计时'
  },
  {
    id: 're-named-limit-resets',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(Weekly|Daily|Monthly)\\s+limit,\\s*resets in\\s+(.+)$',
    exampleEn: 'Weekly limit, resets in 3d 4h',
    exampleZh: '每周限额，3 天 4 小时后重置',
    location: '系统设置 · 模型与配额',
    context: '按周/日/月统计的限额重置时间提示'
  },
  {
    id: 're-model-named-limit',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(.+?)\\s+(Weekly|Daily|Monthly)\\s+limit$',
    exampleEn: 'Gemini 4 Neon Weekly limit',
    exampleZh: 'Gemini 4 Neon 每周限额',
    location: '系统设置 · 模型与配额',
    context: '单个模型的周期限额标题'
  },
  {
    id: 're-resets-in',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Resets in\\s+(.+)$',
    exampleEn: 'Resets in <1m',
    exampleZh: '不到 1 分钟后重置',
    location: '系统设置 · 模型与配额',
    context: '独立的配额重置倒计时标签'
  },
  {
    id: 're-used-limit',
    kind: 'regex',
    sourceKey: '',
    pattern: '^You have used (some|all|most) of your (weekly|5-hour|daily) limit...',
    exampleEn: 'You have used some of your weekly limit, it will fully refresh in 2 days, 4 hours.',
    exampleZh: '您已消耗部分每周额度，将在 2 天 4 小时 后完全重置。',
    location: '系统设置 · 模型与配额',
    context: '模型配额详情页的额度消耗整句说明'
  },
  {
    id: 're-not-used-limit',
    kind: 'regex',
    sourceKey: '',
    pattern: '^You have not used any of your (weekly|5-hour|daily) limit\\.?$',
    exampleEn: 'You have not used any of your weekly limit.',
    exampleZh: '您尚未消耗任何每周额度。',
    location: '系统设置 · 模型与配额',
    context: '模型配额详情页的零消耗提示语'
  },
  {
    id: 're-rel-time',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(\\d+)\\s*(s|sec|m|min|h|hr|d|w|mo|y|yr)s?\\s+ago$',
    exampleEn: '12 mins ago',
    exampleZh: '12 分钟前',
    location: '侧边栏与对话列表',
    context: '对话列表、通知或日志中的相对时间戳'
  },
  {
    id: 're-updated-at',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Updated (?:<Month Day>, )?<Time>$',
    exampleEn: 'Updated Nov 27, 08:30 AM',
    exampleZh: '更新于 11月27日 08:30 AM',
    location: '系统设置 · 模型与配额',
    context: '数据最后刷新时间标记'
  },
  {
    id: 're-worked-for',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Worked for\\s+<dur>(?:\\s*·\\s*<N> updates?)?$',
    exampleEn: 'Worked for 1m 24s · 3 updates',
    exampleZh: '已工作 1m 24s · 3 条进展',
    location: '对话工作区与工具栏',
    context: '对话执行折叠条上的总耗时与进展条数摘要'
  },
  {
    id: 're-thought-for',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Thought for\\s+<dur>$',
    exampleEn: 'Thought for 8s',
    exampleZh: '已思考 8s',
    location: '对话工作区与工具栏',
    context: '推理思考过程折叠条上的思考耗时'
  },
  {
    id: 're-running-for',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Running for\\s+<dur>$',
    exampleEn: 'Running for 14s',
    exampleZh: '已运行 14s',
    location: '终端与命令执行',
    context: '正在运行的命令或后台任务持续时长'
  },
  {
    id: 're-running-cmd',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Running\\s+<cmd>$',
    exampleEn: 'Running npm test',
    exampleZh: '正在运行 npm test',
    location: '终端与命令执行',
    context: '工具调用卡片上的实时命令执行标题（排除标题栏与面包屑）'
  },
  {
    id: 're-ephemeral-summary',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Explored / Ran / Edited <N> files|artifacts|commands$',
    exampleEn: 'Explored 4 files, ran 2 commands, edited 1 file',
    exampleZh: '已探索 4 个文件、已运行 2 条命令、已编辑 1 个文件',
    location: '对话工作区与工具栏',
    context: '工具调用步骤收起后的一行式操作摘要'
  },
  {
    id: 're-ephemeral-active',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(Editing|Reading|Listing|Searching)\\s+<target>$',
    exampleEn: 'Reading config.rs',
    exampleZh: '正在读取 config.rs',
    location: '对话工作区与工具栏',
    context: '智能体正在读写或检索文件时的实时动作提示'
  },
  {
    id: 're-counts',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(\\d+)\\s+(files? changed|tools?|demoted|excluded|updates?|projects?|active conversations)$',
    exampleEn: '3 files changed',
    exampleZh: '3 个文件变更',
    location: '代码审查、Diff 与文件变更',
    context: '各类计数徽章（文件变更、工具数、排除项、活跃会话、项目数、进展数）'
  },
  {
    id: 're-see-all',
    kind: 'regex',
    sourceKey: '',
    pattern: '^See all\\s*\\((\\d+)\\)$ / Show (\\d+) breakdowns / Show (\\d+) more subagents',
    exampleEn: 'See all (12)',
    exampleZh: '查看全部 (12)',
    location: '侧边栏与对话列表',
    context: '折叠列表底部的展开全部/更多项按钮'
  },
  {
    id: 're-search-google',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Search Google for "(.+)"$',
    exampleEn: 'Search Google for "Rust rusqlite"',
    exampleZh: '使用 Google 搜索“Rust rusqlite”',
    location: '系统设置 · 内置浏览器与数据',
    context: '内置浏览器地址栏或右键菜单的 Google 搜索建议'
  },
  {
    id: 're-exited-code',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(?:<summary> · )?Exited with code (-?\\d+)$',
    exampleEn: 'npm test · Exited with code 0',
    exampleZh: 'npm test · 退出码 0',
    location: '终端与命令执行',
    context: '命令执行卡片的退出状态码摘要'
  },
  {
    id: 're-started-side',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Started (from|during) "(.+)"$',
    exampleEn: 'Started from "computeStatusSnapshot"',
    exampleZh: '发起自「computeStatusSnapshot」',
    location: '支线提问（旁路）',
    context: '支线提问顶部的引用原文定位标签'
  },
  {
    id: 're-your-plan-credits',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Your Plan: <name>$ / ^Available AI Credits: <num>$',
    exampleEn: 'Your Plan: Google AI Ultra',
    exampleZh: '当前套餐：Google AI Ultra',
    location: '账户、登录与套餐',
    context: '账户页顶部展示的当前订阅套餐与剩余 AI 积分'
  },
  {
    id: 're-aria-toolbar',
    kind: 'regex',
    sourceKey: '',
    pattern: 'aria-label 动态模式（Model / Permission / Branch / Project / Location / Turn / Load older / Version）',
    exampleEn: 'Select model, current: Gemini 4 Neon',
    exampleZh: '模型，当前：Gemini 4 Neon',
    location: '对话工作区与工具栏',
    context: '输入框底栏按钮、对话轮次导航及版本号的无障碍提示属性（aria-label / title）'
  },
  {
    id: 're-recordings-zip-del',
    kind: 'regex',
    sourceKey: '',
    pattern: '通话录音删除确认 / Zipping <folder>... / Permanently delete ... active conversations',
    exampleEn: 'Deleted 3 recordings (12.4 MB)',
    exampleZh: '已删除 3 条录音 (12.4 MB)',
    location: '系统设置 · 语音与听写',
    context: '通话录音批量删除确认、文件夹打包中提示与项目永久删除确认文案'
  },
  {
    id: 're-server-leaving-compose',
    kind: 'regex',
    sourceKey: '',
    pattern: '(?:<基础模型说明>\\s+)?(?:Leaving|Retiring|Deprecated|Removing) on <Month Day[, Year]>\\.?',
    exampleEn: 'Use Hydrogen for better quality with lower quota usage. Leaving on Nov 30.',
    exampleZh: '改用 Hydrogen 可兼得更高质量与更低配额消耗，将于 11 月 30 日下线。',
    location: '系统设置 · 模型与配额',
    context: '服务端动态下发的模型下线日期短句，支持单独出现或自动与前半句已收录简介拼装'
  },
  {
    id: 're-server-will-be-removed',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(.+?)\\s+will be (?:removed|retired|deprecated)(?:\\s+from Antigravity)?\\s+on\\s+<Date>\\.?$',
    exampleEn: 'GPT-OSS will be removed from Antigravity on November 30, 2026.',
    exampleZh: 'GPT-OSS 将于 2026 年 11 月 30 日从 Antigravity 下线。',
    location: '系统设置 · 模型与配额',
    context: '服务端动态下发的模型或特性排期下线横幅通知（日期或模型名称变更时自动适配）'
  },
  {
    id: 're-server-model-offload',
    kind: 'regex',
    sourceKey: '',
    pattern: '^<ModelA> that may offload routine steps to <ModelB>\\. Same <ModelA>-level quality, fewer tokens used\\.?$',
    exampleEn: 'Neon that may offload routine steps to Hydrogen. Same Neon-level quality, fewer tokens used.',
    exampleZh: '可将常规步骤分流至 Hydrogen 处理的 Neon 模型，在保持同级质量的同时降低 Token 消耗。',
    location: '系统设置 · 模型与配额',
    context: '服务端动态下发的跨模型常规步骤分流说明（模型代号轮换时自动适配）'
  },
  {
    id: 're-signed-in-account',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(?:Signed|Logged) in as <account>$ / ^Connected as <account>$ / ^<Provider>: signed in as <account>$',
    exampleEn: 'Signed in as user@example.com',
    exampleZh: '当前登录身份：user@example.com',
    location: '账户、登录与套餐',
    context: '账户页与插件授权卡片中的动态邮箱/账号登录身份文案（邮箱作为动态变量保留）'
  },
  {
    id: 're-home-greeting-name',
    kind: 'regex',
    sourceKey: '',
    pattern: '^Hey <Name>, what should we build today\\?$ / ^Welcome back, <Name>\\. Where should we pick up\\?$ / ^Good to see you, <Name>\\. What\'s next\\?$',
    exampleEn: 'Hey Alex, what should we build today?',
    exampleZh: '您好，Alex，今天准备构建什么项目？',
    location: '对话工作区与工具栏',
    context: '新对话首页带用户昵称的动态问候标题（昵称作为动态变量保留）'
  },
  {
    id: 're-customization-source-path',
    kind: 'regex',
    sourceKey: '',
    pattern: '^(Global|Workspace|Project): (Included by|Installed in) <path>$',
    exampleEn: 'Global: Included by ~/.gemini/config/skills.json',
    exampleZh: '全局：由 ~/.gemini/config/skills.json 引入',
    location: '自定义、插件与市场',
    context: '技能与规则列表项的来源路径说明（本机文件路径作为动态变量保留）'
  },
  {
    id: 're-token-budget-meters',
    kind: 'regex',
    sourceKey: '',
    pattern: '<N> / <M> tokens (<P>%) / (<N> tokens) <P>% / <Label>: <N> tokens / <P>% used',
    exampleEn: '6,456 / 20,000 tokens (32.3%)',
    exampleZh: '6,456 / 20,000 Token (32.3%)',
    location: '自定义、插件与市场',
    context: '自定义规则、技能与上下文窗口面板中的动态 Token 预算占比与计数'
  },
  {
    id: 're-marketplace-see-more',
    kind: 'regex',
    sourceKey: '',
    pattern: 'See <N> more [noun] / See more in <Shelf> / Show <N> more / Show all (<N>)',
    exampleEn: 'See 9 more',
    exampleZh: '查看另外 9 项',
    location: '自定义、插件与市场',
    context: '插件市场书架与列表折叠区的动态展开更多按钮文案'
  },
  {
    id: 're-attr-customizations',
    kind: 'regex',
    sourceKey: '',
    pattern: 'Install <Item> / Toggle <Item> / More actions for <Item> / Details for <Item> / Plugins in <Shelf>',
    exampleEn: 'More actions for agy-customizations',
    exampleZh: 'agy-customizations 的更多操作',
    location: '自定义、插件与市场',
    context: '插件市场卡片、已安装技能与开关控件的动态无障碍提示（aria-label）'
  },
  {
    id: 're-live-status-and-search',
    kind: 'regex',
    sourceKey: '',
    pattern: 'Still thinking, <N>s / <N> task(s) running / <N> tools enabled / No settings match “<q>”',
    exampleEn: 'Still thinking, 16 seconds',
    exampleZh: '仍在思考（16 秒）',
    location: '对话工作区与工具栏',
    context: '长时间推理播报、后台运行任务数、MCP 工具启用数与搜索无匹配提示'
  },
  {
    id: 're-credentials-and-cloud-workspace',
    kind: 'regex',
    sourceKey: '',
    pattern: 'Replace/Add (secret|environment variable): <Name> / Environment variable "<X>" is reserved|already used... / No server is listening on port <P>...',
    exampleEn: 'Replace secret: Service API Key',
    exampleZh: '替换密钥：Service API Key',
    location: '系统设置 · 权限与安全',
    context: '运行环境网络密钥与环境变量弹窗动态标题、键名冲突校验提示及云端工作区端口状态说明'
  }
];

const RE_PRIVACY_EMAIL = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const RE_PRIVACY_LOCAL_PATH =
  /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|private|mnt|opt)\/[\w.@~-]+|~\/[\w.@~-])/;

export function buildCatalog({ silent = false } = {}) {
  const rawDict = JSON.parse(fs.readFileSync(I18N_PATH, 'utf8').replace(/^\uFEFF/, ''));
  const hkPath = path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-HK.json');
  const jaPath = path.join(ROOT_DIR, 'core', 'locales', 'app', 'ja.json');
  const hkDict = fs.existsSync(hkPath) ? JSON.parse(fs.readFileSync(hkPath, 'utf8').replace(/^\uFEFF/, '')) : {};
  const jaDict = fs.existsSync(jaPath) ? JSON.parse(fs.readFileSync(jaPath, 'utf8').replace(/^\uFEFF/, '')) : {};
  let existing = { version: 1, entries: {}, discovered: {}, dynamicRules: [] };
  if (fs.existsSync(CATALOG_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') {
        existing = {
          version: 1,
          entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
          discovered: parsed.discovered && typeof parsed.discovered === 'object' ? parsed.discovered : {},
          dynamicRules: Array.isArray(parsed.dynamicRules) ? parsed.dynamicRules : []
        };
      }
    } catch {}
  }

  const nextEntries = {};
  const keys = Object.keys(rawDict).filter((k) => !k.startsWith('_'));
  const locationCounts = {};

  keys.forEach((key, idx) => {
    const val = rawDict[key];
    const isSkipped = val === null || val === key;
    const prev = existing.entries[key];

    const autoLocation = classifyLocation(key, typeof val === 'string' ? val : '', idx);
    const autoDetail = detectUiRoleAndContext(key, typeof val === 'string' ? val : '', autoLocation);

    const location = prev && prev.edited && prev.location ? prev.location : autoLocation;
    const context = prev && prev.edited && prev.context ? prev.context : autoDetail.context;
    const uiRole = prev && prev.edited && prev.uiRole ? prev.uiRole : autoDetail.uiRole;

    let lastTranslation = prev && typeof prev.lastTranslation === 'string' ? prev.lastTranslation : '';
    const lastTranslations =
      prev && prev.lastTranslations && typeof prev.lastTranslations === 'object'
        ? Object.assign({}, prev.lastTranslations)
        : {};
    if (!isSkipped && typeof val === 'string' && val.trim()) {
      lastTranslation = val;
      lastTranslations['zh-CN'] = val;
    }
    if (typeof hkDict[key] === 'string' && hkDict[key] !== key && hkDict[key].trim()) {
      lastTranslations['zh-HK'] = hkDict[key];
    }
    if (typeof jaDict[key] === 'string' && jaDict[key] !== key && jaDict[key].trim()) {
      lastTranslations.ja = jaDict[key];
    }

    nextEntries[key] = {
      location,
      context,
      uiRole,
      lastTranslation,
      lastTranslations,
      edited: Boolean(prev && prev.edited),
      source: prev && prev.source ? prev.source : 'dict',
      liveSeen: Boolean(prev && prev.liveSeen),
      liveDomContext: prev && typeof prev.liveDomContext === 'string' ? prev.liveDomContext : ''
    };
    locationCounts[location] = (locationCounts[location] || 0) + 1;
  });

  // Prune any discovered entry that has since been added to core/i18n.json or contains private emails / local paths
  const nextDiscovered = {};
  for (const [k, meta] of Object.entries(existing.discovered || {})) {
    if (
      !Object.prototype.hasOwnProperty.call(nextEntries, k) &&
      !RE_PRIVACY_EMAIL.test(k) &&
      !RE_PRIVACY_LOCAL_PATH.test(k)
    ) {
      nextDiscovered[k] = meta;
    }
  }

  const out = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: nextEntries,
    discovered: nextDiscovered,
    dynamicRules: DYNAMIC_RULES
  };

  fs.mkdirSync(path.dirname(CATALOG_PATH), { recursive: true });
  const tmpPath = `${CATALOG_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, CATALOG_PATH);

  if (!silent) {
    console.log(
      `[i18n-catalog] Generated ${Object.keys(nextEntries).length} static entries + ${DYNAMIC_RULES.length} dynamic/contextual rules -> ${CATALOG_PATH}`
    );
    const sortedLocs = Object.entries(locationCounts).sort((a, b) => b[1] - a[1]);
    for (const [loc, cnt] of sortedLocs) {
      console.log(`  - ${loc}: ${cnt}`);
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  buildCatalog();
}
