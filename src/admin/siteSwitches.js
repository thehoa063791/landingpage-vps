import React from 'react';
import { Skeleton, notify, confirmAction } from './ui.js';
import './siteSwitches.css';

// Growth > Bật/Tắt (src/siteSwitches.js): switch funnels, learning courses, website, blog and
// redirects off and on. A switched-off part shows "Chương trình đã tạm dừng"; nothing is deleted.
const h = React.createElement;
const fmt = n => new Intl.NumberFormat('vi-VN').format(Number(n || 0));
const when = value => value ? new Date(value).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
const SECTIONS = [
  { kind: 'funnel', title: 'Phễu (landing page)', hint: 'Trang chính, trang cảm ơn, thanh toán, link vào học và form đăng ký của từng phễu.' },
  { kind: 'learning', title: 'Khu học', hint: 'Tắt thì học viên cũ cũng không vào học được, kể cả đăng nhập.' },
  { kind: 'website', title: 'Website và blog', hint: 'Các trang giữ từ WordPress trên phamthanhbien.com và blog.' },
];

function Switch({ checked, busy, onChange, label }) {
  return h('label', { className: 'sw-switch' },
    h('input', { type: 'checkbox', role: 'switch', checked, disabled: busy, onChange: e => onChange(e.target.checked), 'aria-label': label }),
    h('span', { className: 'sw-track', 'aria-hidden': 'true' }),
    h('span', { className: 'sw-state' }, checked ? 'Đang bật' : 'Đang tắt'));
}

export default function SiteSwitchesPage({ apiFetch, openModule, ui }) {
  const { Card, Button, Badge } = ui;
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState('');
  React.useEffect(() => {
    apiFetch('/admin/site-switches').then(setData).catch(e => setError(e.message));
  }, [apiFetch]);

  async function run(key, path, method, body, message) {
    setBusy(key);
    try {
      setData(await apiFetch(`/admin/site-switches${path}`, { method, quiet: true, ...(body ? { body: JSON.stringify(body) } : {}) }));
      notify(message);
    } catch { /* apiFetch already showed the error */ }
    finally { setBusy(''); }
  }
  const toggle = (unit, enabled) => run(unit.id, '/unit', 'PUT', { id: unit.id, enabled }, `${enabled ? 'Đã bật' : 'Đã tắt'} ${unit.name}.`);
  async function pause() {
    if (!await confirmAction('Tạm dừng toàn bộ? Mọi phễu, khu học, website, blog và redirect sẽ hiện trang "Chương trình đã tạm dừng" và không nhận đăng ký mới. Trang admin vẫn hoạt động. Hãy tắt quảng cáo và automation riêng.')) return;
    run('pause', '/pause', 'POST', null, 'Đã tạm dừng toàn bộ.');
  }
  async function resume() {
    if (!await confirmAction('Bật lại toàn bộ? Những phần đang bật trước khi tạm dừng sẽ bật lại; phần đã tắt từ trước vẫn tắt.', false)) return;
    run('resume', '/resume', 'POST', null, 'Đã bật lại toàn bộ.');
  }
  async function redirects(enabled, group = null) {
    const scope = group === null ? 'tất cả redirect' : `nhóm "${group || 'Không nhóm'}"`;
    if (!enabled && !await confirmAction(`Tắt ${scope}? Các đường dẫn này sẽ hiện trang "Chương trình đã tạm dừng".`)) return;
    run(`rd:${group}`, '/redirects', 'POST', { enabled, ...(group === null ? {} : { group }) }, `${enabled ? 'Đã bật' : 'Đã tắt'} ${scope}.`);
  }

  if (error) return h('p', { className: 'sw-warn' }, error);
  if (!data) return h(Skeleton);
  const paused = data.paused;
  const on = data.units.filter(u => u.enabled).length;
  return h('div', { className: 'sw-page' },
    h(Card, { className: `sw-card sw-master${paused ? ' is-paused' : ''}` },
      h('div', { className: 'sw-head' },
        h('div', null,
          h('h3', null, paused ? 'Đang tạm dừng toàn bộ' : 'Tạm dừng toàn bộ'),
          h('p', { className: 'sw-muted' }, paused
            ? `Tạm dừng lúc ${when(paused.at)}${paused.by ? ` bởi ${paused.by}` : ''}. Bật lại toàn bộ sẽ bật lại đúng những phần và ${fmt(paused.redirects)} redirect đang bật trước đó.`
            : `${fmt(on)}/${fmt(data.units.length)} phần đang bật · ${fmt(data.redirects.enabled)}/${fmt(data.redirects.total)} redirect đang bật. Một nút tắt tất cả, hệ thống nhớ trạng thái để bật lại đúng như cũ.`)),
        paused
          ? h(Button, { type: 'button', disabled: !!busy, onClick: resume }, busy === 'resume' ? 'Đang bật...' : 'Bật lại toàn bộ')
          : h(Button, { type: 'button', disabled: !!busy, onClick: pause }, busy === 'pause' ? 'Đang tạm dừng...' : 'Tạm dừng toàn bộ')),
      h('p', { className: 'sw-notice' }, 'Công tắc không dừng quảng cáo Facebook/Google, automation n8n hay email đã lên lịch: hãy tắt chúng riêng. Trang admin luôn hoạt động.')),
    SECTIONS.map(section => {
      const rows = data.units.filter(u => u.kind === section.kind);
      if (!rows.length) return null;
      return h(Card, { key: section.kind, className: 'sw-card' },
        h('h3', null, section.title),
        h('p', { className: 'sw-muted' }, section.hint),
        h('ul', { className: 'sw-list' }, rows.map(unit => h('li', { key: unit.id, className: unit.enabled ? '' : 'is-off' },
          h('div', { className: 'sw-name' },
            h('strong', null, unit.name),
            h('a', { href: unit.url, target: '_blank', rel: 'noopener noreferrer' }, unit.url)),
          h(Switch, { checked: unit.enabled, busy: !!busy, label: `${unit.name}: bật/tắt`, onChange: enabled => toggle(unit, enabled) })))));
    }),
    h(Card, { className: 'sw-card' },
      h('div', { className: 'sw-head' },
        h('div', null,
          h('h3', null, 'Redirect'),
          h('p', { className: 'sw-muted' }, `${fmt(data.redirects.enabled)}/${fmt(data.redirects.total)} redirect đang bật. Bật/tắt từng link ở trang Redirect.`)),
        h('div', { className: 'sw-actions' },
          h(Button, { type: 'button', variant: 'outline', disabled: !!busy, onClick: () => redirects(false) }, 'Tắt tất cả'),
          h(Button, { type: 'button', variant: 'outline', disabled: !!busy, onClick: () => redirects(true) }, 'Bật tất cả'),
          openModule ? h(Button, { type: 'button', variant: 'outline', onClick: () => openModule('redirects') }, 'Mở trang Redirect') : null)),
      data.redirects.groups.length ? h('ul', { className: 'sw-list' }, data.redirects.groups.map(g => h('li', { key: g.group, className: g.enabled ? '' : 'is-off' },
        h('div', { className: 'sw-name' },
          h('strong', null, g.group || 'Không nhóm'),
          h('span', null, `${fmt(g.enabled)}/${fmt(g.total)} đang bật`)),
        h('div', { className: 'sw-actions' },
          g.enabled ? h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => redirects(false, g.group) }, 'Tắt nhóm') : null,
          g.enabled < g.total ? h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => redirects(true, g.group) }, 'Bật nhóm') : null,
          g.enabled === g.total ? h(Badge, { tone: 'success' }, 'Bật hết') : g.enabled === 0 ? h(Badge, { tone: 'neutral' }, 'Tắt hết') : null)))) : null));
}
