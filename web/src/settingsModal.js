import React from 'react';
import { Modal, Switch } from '@heroui/react';
import { NumberField } from '@heroui/react/number-field';
import { RadioGroup } from '@heroui/react/radio-group';
import { Radio } from '@heroui/react/radio';
import { useHostModal } from './hostModal.js';
import hostModalCss from '../host-modal.css?inline';
import { loadSettings, saveSettings, onSettingsChange } from './settings.js';

const h = React.createElement;

// 与 App.jsx 的 HostModalBackdrop 同构，但直接引 CSS、不回 App.jsx，避免循环 import。
// Container 必须是 Backdrop 的子节点：写成兄弟会走 RAC 的 standalone overlay 分支，进不了宿主 root。
function Backdrop(props) {
  const modal = useHostModal(hostModalCss);
  if (modal === null) return null;
  const blocked = modal.root && !modal.isTop;
  return h(Modal.Backdrop, {
    ...props,
    UNSTABLE_portalContainer: modal.root,
    isDismissable: blocked ? false : props.isDismissable,
    isKeyboardDismissDisabled: blocked || props.isKeyboardDismissDisabled,
  });
}

function Row({ label, hint, children }) {
  return h('div', { className: 'gh-setting' },
    h('div', null, h('b', null, label), hint ? h('span', null, hint) : null),
    children);
}

function Toggle({ label, hint, checked, onChange }) {
  return h(Row, { label, hint },
    h(Switch, { 'aria-label': label, isSelected: checked, onChange },
      h(Switch.Content, null, h(Switch.Control, null, h(Switch.Thumb)))));
}

function Choice({ label, value, onChange, options }) {
  return h(Row, { label },
    h(RadioGroup, { 'aria-label': label, value, onChange },
      h('div', { className: 'settings-radios' },
        options.map((o) => h(Radio, { key: o.value, value: o.value },
          h(Radio.Content, null,
            h(Radio.Control, null, h(Radio.Indicator, null)),
            o.label))))));
}

// 输入中间态（清空 / 越界）只留在本地 draft，合法值才回写存储；
// 非法中间态不落库，显示值由 react-stately commit 钳制，normalize 兜底。
function Num({ label, hint, value, min, max, onChange }) {
  const [draft, setDraft] = React.useState(value);
  React.useEffect(() => { setDraft(value); }, [value]);
  const legal = (v) => Number.isFinite(v) && v >= min && v <= max;
  return h(Row, { label, hint },
    h(NumberField, {
      'aria-label': label,
      value: Number.isFinite(draft) ? draft : NaN,
      minValue: min,
      maxValue: max,
      step: 1,
      onChange: (v) => { setDraft(v); if (legal(v)) onChange(Math.round(v)); },
    },
    h(NumberField.Group, null,
      h(NumberField.DecrementButton, null, '−'),
      h(NumberField.Input, null),
      h(NumberField.IncrementButton, null, '+'))));
}

/* 表单本体：无 Modal / 无 Backdrop / 不锁滚动，BH 设置页与 DSH 浮层共用同一份。 */
export function SettingsPanel() {
  const [cfg, setCfg] = React.useState(() => loadSettings());
  React.useEffect(() => onSettingsChange(setCfg), []);
  // 一组一个 patch：只写这一组，其它组原样带过，saveSettings 会丢掉未声明的键。
  const set = (group, key) => (v) => setCfg(saveSettings({ [group]: { ...cfg[group], [key]: v } }));

  return h('div', { className: 'settings-panel' },
    h('div', { className: 'settings-group', 'data-group': 'todoFloat' },
      h('h3', null, '待办悬浮窗'),
      h(Toggle, {
        label: '启用待办悬浮窗', hint: '在面板上常驻待办入口',
        checked: cfg.todoFloat.enabled, onChange: set('todoFloat', 'enabled'),
      }),
      h(Toggle, {
        label: '随Concerto启动',
        checked: cfg.todoFloat.autostart, onChange: set('todoFloat', 'autostart'),
      })),
    h('div', { className: 'settings-group', 'data-group': 'openItems' },
      h('h3', null, '待办检查'),
      h(Choice, {
        label: '角标规则', value: cfg.openItems.badgeRule, onChange: set('openItems', 'badgeRule'),
        options: [{ value: 'attention', label: '只数需人工项' }, { value: 'all', label: '数全部待办' }],
      }),
      h(Num, {
        label: '检查间隔（小时）', hint: '1–72 小时',
        value: cfg.openItems.intervalHours, min: 1, max: 72, onChange: set('openItems', 'intervalHours'),
      }),
      h(Choice, {
        label: '排序方式', value: cfg.openItems.sortMode, onChange: set('openItems', 'sortMode'),
        options: [{ value: 'auto', label: '自动（按风险）' }, { value: 'manual', label: '手动（保持原序）' }],
      })),
    h('div', { className: 'settings-group', 'data-group': 'ui' },
      h('h3', null, '界面'),
      h(Toggle, {
        label: '显示 issue 关联',
        checked: cfg.ui.showIssueLinks, onChange: set('ui', 'showIssueLinks'),
      })));
}

export function SettingsModal({ onClose }) {
  const dialog = h(Modal.Dialog, { className: 'gh-dialog settings-dialog', 'aria-label': '设置 · 界面偏好' },
    h(Modal.Header, { className: 'gh-dialog-head' },
      h(Modal.Heading, null, '设置 · 界面偏好'),
      h(Modal.CloseTrigger, { 'aria-label': '关闭设置' }, '×')),
    h(Modal.Body, { className: 'gh-dialog-body' }, h(SettingsPanel)));

  return h(Modal.Root, { isOpen: true, onOpenChange: (open) => { if (!open) onClose(); } },
    h(Backdrop, { className: 'gh-modal-backdrop', isDismissable: true },
      h(Modal.Container, { className: 'gh-modal-container' }, dialog)));
}
