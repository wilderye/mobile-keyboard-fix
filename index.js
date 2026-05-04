/**
 * Mobile Keyboard Fix — SillyTavern 原生插件 (Extension)
 *
 * 解决移动端两大键盘问题：
 *
 * Feature 1: 减少误触唤起（仅移动端）
 *   覆盖 textarea.focus() 方法，仅在用户触碰后的短窗口内放行；
 *   生成期间添加 readonly 属性 + 幽灵焦点防护。
 *
 * Feature 2: AutoComplete 性能优化（全平台）
 *   Monkey-patch AutoComplete.prototype，为 updatePosition /
 *   updateFloatingPosition 注入 isActive 守卫，消除虚拟键盘
 *   弹出时 38 个实例的无效强制重排。
 *   首次安装时默认关闭 "Show in all macro fields"（不影响展开编辑器和 Ctrl+Space）。
 */

import { isMobile } from '../../../RossAscends-mods.js';
import { eventSource, event_types } from '../../../events.js';
import { AutoComplete } from '../../../autocomplete/AutoComplete.js';
import { power_user } from '../../../power-user.js';
import { saveSettingsDebounced } from '../../../../script.js';

const LOG_PREFIX = '[mobile-keyboard-fix]';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Feature 2: AutoComplete 性能优化（全平台，始终生效）
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * 为 AutoComplete.prototype.updatePosition 和 updateFloatingPosition
 * 注入 isActive 守卫。
 *
 * 问题根因：resize 事件触发时，所有 38 个 AutoComplete 实例的
 * updatePosition() 都会执行昂贵的 DOM 查询（getBoundingClientRect、
 * getComputedStyle、克隆节点等），但任意时刻最多只有 1 个实例处于
 * isActive=true 状态。守卫使未激活的实例在第一行就返回。
 */
function patchAutoComplete() {
    const origUpdatePosition = AutoComplete.prototype.updatePosition;
    AutoComplete.prototype.updatePosition = function () {
        if (!this.isActive) return;
        return origUpdatePosition.call(this);
    };

    const origUpdateFloatingPosition = AutoComplete.prototype.updateFloatingPosition;
    AutoComplete.prototype.updateFloatingPosition = function () {
        if (!this.isActive) return;
        return origUpdateFloatingPosition.call(this);
    };

    console.info(`${LOG_PREFIX} AutoComplete.prototype patched — isActive guard injected`);
}

/** localStorage 键：标记"首次默认关闭 Show in all macro fields"是否已执行 */
const MKF_MACRO_INIT_KEY = 'mkf_showInAllMacroFields_initialized';

/**
 * 首次安装时默认关闭 "Show in all macro fields"。
 *
 * 使用 localStorage 标记确保只在插件首次加载时执行一次。
 * 之后无论用户如何修改该选项，插件都不再干预。
 * 需在 DOM 就绪后调用，以便同步 UI checkbox 状态。
 */
function initShowInAllMacroFieldsDefault() {
    // 已经初始化过 -> 不再干预，尊重用户设置
    if (localStorage.getItem(MKF_MACRO_INIT_KEY)) return;

    try {
        if (power_user?.stscript?.autocomplete) {
            power_user.stscript.autocomplete.showInAllMacroFields = false;
            // 同步 UI checkbox，确保视觉与数据一致
            $('#stscript_autocomplete_showInAllMacroFields').prop('checked', false);
            saveSettingsDebounced();
            // 成功后才标记已初始化，后续加载不再执行
            localStorage.setItem(MKF_MACRO_INIT_KEY, '1');
            console.info(`${LOG_PREFIX} First install: "Show in all macro fields" set to off`);
        }
    } catch {
        console.debug(`${LOG_PREFIX} showInAllMacroFields not available, skipping`);
    }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Feature 1: 减少误触唤起（仅移动端）
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/** 用于标记 .focus() 已被覆盖，防止热重载时叠加覆盖 */
const MKF_OVERRIDE_KEY = '__mkf_override';

/** 用户触碰 textarea 后允许 .focus() 放行的时间窗口（毫秒） */
const TOUCH_WINDOW_MS = 300;

/**
 * 设置移动端键盘防误触逻辑：
 * 1. 覆盖 textarea.focus()，仅在用户刚触碰后放行
 * 2. 生成期间添加 readonly 属性，防止浏览器因布局抖动弹出键盘
 * 3. 生成期间幽灵焦点防护：用户误触 textarea 后点别处时主动 blur
 */
function setupMobileKeyboardFix() {
    if (!isMobile()) {
        console.info(`${LOG_PREFIX} Not mobile — skipping keyboard fix`);
        return;
    }

    /** @type {HTMLTextAreaElement} */
    const textarea = document.getElementById('send_textarea');
    if (!textarea) {
        console.warn(`${LOG_PREFIX} #send_textarea not found`);
        return;
    }

    // 防止热重载时叠加覆盖
    if (textarea.focus[MKF_OVERRIDE_KEY]) {
        console.info(`${LOG_PREFIX} .focus() already overridden, skipping`);
        return;
    }

    console.info(`${LOG_PREFIX} Mobile detected — setting up keyboard fix`);

    // ── 覆盖 .focus() ──
    const originalFocus = textarea.focus.bind(textarea);
    let lastTouchTime = 0;

    textarea.addEventListener('touchstart', () => {
        lastTouchTime = Date.now();
        textarea.removeAttribute('readonly');
    }, { passive: true });

    const overriddenFocus = function () {
        if (Date.now() - lastTouchTime < TOUCH_WINDOW_MS) {
            originalFocus();
        }
        // 超过时间窗口：非用户触发的程序化调用，吞掉
    };
    overriddenFocus[MKF_OVERRIDE_KEY] = true;
    textarea.focus = overriddenFocus;

    // ── 生成期间加 readonly（防幽灵键盘）──
    // readonly 由 touchstart 移除，而非生成结束事件，避免使用 blur()
    let isGenerating = false;

    eventSource.on(event_types.GENERATION_STARTED, (type, params, isDryRun) => {
        if (isDryRun) return;
        isGenerating = true;
        textarea.setAttribute('readonly', 'true');
    });

    eventSource.on(event_types.GENERATION_ENDED, () => {
        isGenerating = false;
    });

    eventSource.on(event_types.GENERATION_STOPPED, () => {
        isGenerating = false;
    });

    // ── 生成期间幽灵焦点防护 ──
    // 生成期间用户误触 textarea 后点别处，浏览器不会自动 blur，
    // 此时 activeElement 仍是 textarea，DOM 布局变化会重新弹出键盘。
    // 在 touchstart 捕获阶段检测：若正在生成 + 焦点在 textarea + 触碰点不在 textarea → 主动 blur
    document.addEventListener('touchstart', (e) => {
        lastTouchTime = Date.now();
        if (!isGenerating) return;
        if (document.activeElement !== textarea) return;
        if (e.target === textarea || textarea.contains(e.target)) return;
        textarea.blur();
    }, { passive: true });

    console.info(`${LOG_PREFIX} Mobile keyboard fix active`);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 入口
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// Feature 2 性能补丁：在模块顶层执行（越早越好，赶在 initMacroAutoComplete 之前）
try {
    patchAutoComplete();
} catch (e) {
    console.error(`${LOG_PREFIX} AutoComplete isActive guard patch failed:`, e);
}

// Feature 1 + "Show in all macro fields" 默认值：需要等 DOM 就绪
jQuery(() => {
    try {
        setupMobileKeyboardFix();
    } catch (e) {
        console.error(`${LOG_PREFIX} Feature 1 (mobile keyboard fix) failed:`, e);
    }

    try {
        initShowInAllMacroFieldsDefault();
    } catch (e) {
        console.error(`${LOG_PREFIX} "Show in all macro fields" default init failed:`, e);
    }
});
