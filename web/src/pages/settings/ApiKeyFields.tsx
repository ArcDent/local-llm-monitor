import type { ComponentChildren } from 'preact';
import { useId, useMemo } from 'preact/hooks';
import type { ApiAccess, ApiKey, KeyScope } from '../../api/types';
import { Disclosure, Fold } from '../../components/Disclosure';
import { Icon } from '../../components/Icon';
import { ValueList } from '../../components/ValueList';
import { t, type MessageKey } from '../../i18n';
import { bindText, cleanDomains, domainProblem, domainsOf, type Host, hostsOf, KIND, type Kind, kindIn, nameProblem, SCOPES, urlOf } from './apiAccess';

/** 两张新建表单共用的草稿。没手改过的留 null，按给谁用取默认值。 */
export interface KeyDraft {
  who: 'app' | 'phone';
  name: string | null;
  scope: KeyScope | null;
  domains: string[];
  domainsOpen: boolean;
  /** 手机会收到的地址，自己勾过的才记。 */
  chosen: Record<string, boolean>;
  /** 每个域名对外的端口。 */
  ports: Record<string, string>;
}
export const NEW_KEY: KeyDraft = { who: 'app', name: null, scope: null, domains: [], domainsOpen: false, chosen: {}, ports: {} };
export interface KeyErrors { name?: string; domains?: string[]; addrs?: string }

function phoneName(keys: ApiKey[]): string {
  for (let i = 1; ; i++) { const name = i > 1 ? `${t('keyPhone')} ${i}` : t('keyPhone'); if (!keys.some(key => key.name === name)) return name; }
}
/** 二维码最多装这么多，再多手机扫着费劲。 */
const MOST_ADDRS = 5, MOST_BYTES = 400;

export type KeyPlan = ReturnType<typeof planKey>;
/** 按草稿算出要建的密钥和交给手机的地址。listen 是会监听的地址。 */
export function planKey(draft: KeyDraft, info: ApiAccess, listen: string[], port: number | string) {
  const phone = draft.who === 'phone', hosts = hostsOf(info), domains = cleanDomains(draft.domains);
  const of = (kind: Kind) => listen.filter(address => kindIn(hosts, address) === kind).sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')));
  const items = ([['lan', of('lan')], ['tailscale', of('tailscale')], ['domain', domains.filter(domain => !domainProblem(domain))]] as [Kind | 'domain', string[]][]).flatMap(([kind, list]) => list.map((id, i) => {
    const typed = draft.ports[id] ?? '443', outer = /^\d+$/.test(typed) ? String(Number(typed)) : typed, isDomain = kind === 'domain';
    return { id, kind, on: draft.chosen[id] ?? i === 0, port: typed, url: !isDomain ? urlOf(id, port) : `https://${id}${outer === '443' ? '' : `:${outer}`}`,
      bad: isDomain && !(/^\d+$/.test(outer) && Number(outer) >= 1 && Number(outer) <= 65535) };
  }));
  const picked = items.filter(item => item.on), addrs = phone ? picked.map(item => item.url) : [];
  const long = picked.length > MOST_ADDRS || new TextEncoder().encode(bindText(info.machine_id, picked.map(item => item.url), 'x'.repeat(58))).length > MOST_BYTES;
  return {
    phone, items, picked, addrs, name: (draft.name ?? (phone ? phoneName(info.keys) : '')).trim(), shown: draft.name ?? (phone ? phoneName(info.keys) : ''),
    scope: draft.scope ?? (phone ? 'full' as const : 'read' as const), domains,
    /** 不用等提交就能看出来的问题。 */
    problem: picked.some(item => item.bad) ? t('keyAddrPortInvalid') : long ? t('keyAddrLong') : '',
  };
}
/** 提交前核对，没问题返回 null。 */
export function checkKey(plan: KeyPlan, keys: ApiKey[]): KeyErrors | null {
  const name = nameProblem(plan.name, keys), domains = plan.domains.map(domainProblem), addrs = !plan.phone || plan.problem ? '' : !plan.items.length ? ' ' : !plan.picked.length ? t('apiHostRequired') : '';
  return name || domains.some(Boolean) || addrs || plan.phone && plan.problem ? { name, domains, addrs } : null;
}

/** 一个问题两个选项，横排成一行。 */
export function ChoicePair<T extends string>({ label, options, value, onPick }: { label: string; options: [T, MessageKey, string][]; value: T; onPick: (id: T) => void }) {
  const name = useId();
  return <div class="entry-choices choice-pair" role="radiogroup" aria-label={label}>{options.map(([id, title, note]) => <label key={id} class="entry-choice">
    <input type="radio" name={name} value={id} checked={value === id} onChange={() => onPick(id)} /><span><b>{t(title)}</b><small class="soft">{note}</small></span></label>)}</div>;
}
export const WhoPick = ({ value, onPick }: { value: KeyDraft['who']; onPick: (who: KeyDraft['who']) => void }) => <Group title={t('apiWho')}>
  <ChoicePair label={t('apiWho')} value={value} onPick={onPick} options={[['app', 'apiWhoApp', t('apiWhoAppNote')], ['phone', 'apiWhoPhone', t('apiWhoPhoneNote')]]} /></Group>;
export const Group = ({ title, bad, children }: { title: string; bad?: boolean; children: ComponentChildren }) => <div class="key-group" data-bad={bad ? '' : undefined}><h3>{title}</h3>{children}</div>;
export const Problem = ({ children }: { children?: string }) => (children?.trim() ? <p class="field-hint bad-fg" role="alert">{children}</p> : null);
/** 警告：出现时直接显示完整，没有了才收高。 */
export const Warn = ({ show, children }: { show: boolean; children: ComponentChildren }) => <Disclosure open={show} direct><div class="warn-slot"><div class="banner warn"><div class="banner-body">{children}</div></div></div></Disclosure>;

export function ScopePick({ value, onPick, best }: { value: KeyScope; onPick: (scope: KeyScope) => void; best?: KeyScope }) {
  const name = useId();
  return <div class="entry-choices" role="radiogroup" aria-label={t('keyScope')}>{SCOPES.map(({ id, label, note }) => <label key={id} class="entry-choice">
    <input type="radio" name={name} value={id} checked={value === id} onChange={() => onPick(id)} /><span><b>{t(label)}{id === best && <span class="badge accent">{t('scopeBest')}</span>}</b><small class="soft">{t(note)}</small></span></label>)}</div>;
}

/** 勾选监听地址，一行一个。 */
export function HostPicks({ hosts, picked, onToggle }: { hosts: Host[]; picked: string[]; onToggle: (address: string, on: boolean) => void }) {
  return <div class="addr-picks">{hosts.map(({ address, kind, gone }) => <label key={address} class="check-row addr-pick">
    <input type="checkbox" checked={picked.includes(address)} onChange={e => onToggle(address, e.currentTarget.checked)} /><span class="mono">{address}</span><span class="soft">{t(KIND[kind])}</span>
    {gone && <span class="status-mark"><i class="status-dot warn" /><span class="warn-fg">{t('apiHostGone')}</span></span>}</label>)}</div>;
}

interface DomainProps { values: string[]; onChange: (next: string[]) => void; open: boolean; onToggle: (open: boolean) => void; errors?: string[]; keys: ApiKey[]; port: number }
/** 允许的域名：收起时一行摘要，展开后一行一个。 */
export function DomainFold({ values, onChange, open, onToggle, errors, keys, port }: DomainProps) {
  const id = useId(), list = cleanDomains(values);
  // 打字时标签的顺序不能变，只在第一次显示时取一次。
  const used = useMemo(() => domainsOf(keys).slice(0, 6), []);
  const summary = !list.length ? <span class="is-default">{t('keyDomainNone')}</span> : list.length > 1 ? t('keyDomainCount', { count: list.length }) : <span title={list[0]}>{list[0]}</span>;
  return <Fold id={id} title={t('keyDomains')} summary={summary} open={open} onToggle={onToggle}><div class="fold-body stack-sm">
    <ValueList values={values} onChange={onChange} errors={errors} max={10} label={t('keyDomain')} removeLabel={t('keyDomainRemove')} addLabel={t('keyDomainAdd')} placeholder="llm.example.com" />
    {used.length > 0 && <div class="stack-xs"><span class="field-hint">{t('keyDomainUsed')}</span><div class="domain-tags">{used.map(domain => {
      const had = list.includes(domain);
      return <button key={domain} type="button" class="template-item domain-tag mono" disabled={had || values.length >= 10} onClick={() => onChange([...values.filter(item => item.trim()), domain])}><Icon name={had ? 'check' : 'plus'} size={12} /><span>{domain}</span></button>;
    })}</div></div>}
    <p class="field-hint">{t('keyDomainHint', { port })}</p></div></Fold>;
}

/** 交给手机的地址，写进二维码。 */
function PhoneAddrs({ plan, info, set, draft, error }: { plan: KeyPlan; info: ApiAccess; set: (patch: Partial<KeyDraft>) => void; draft: KeyDraft; error?: string }) {
  const { items, problem } = plan;
  function mark(id: string, isDomain: boolean) {
    if (isDomain) return <span class="soft">{t('keyAddrDomain')}</span>;
    const now = info.config.enabled ? info.listeners.find(item => item.address === id) : undefined;
    if (!now) return <span class="soft">{t('keyAddrOff')}</span>;
    const [tone, word] = ({ listening: ['good', 'entryListening'], waiting: ['warn', 'keyAddrRetry'], error: ['bad', 'keyAddrBad'] } as const)[now.state];
    return <span class="status-mark"><i class={`status-dot ${tone}`} /><span>{t(word)}</span></span>;
  }
  return <Group title={t('keyAddrs')} bad={Boolean(error || problem)}>
    {items.length > 0 && <div class="addr-list">{items.map(({ id, kind, on, port, url, bad }) => <div key={id} class="addr-row">
      <label class="check-row"><input type="checkbox" checked={on} onChange={e => set({ chosen: { ...draft.chosen, [id]: e.currentTarget.checked } })} />
        <span class="mono">{kind === 'domain' ? `https://${id}` : url}</span>{kind !== 'domain' && <span class="soft">{t(KIND[kind])}</span>}</label>
      {kind === 'domain' && <input class="input mono addr-port" value={port} inputMode="numeric" aria-label={t('keyAddrPort', { name: id })} aria-invalid={on && bad ? true : undefined} onInput={e => set({ ports: { ...draft.ports, [id]: e.currentTarget.value.trim() } })} />}
      <span class="addr-state">{mark(id, kind === 'domain')}</span></div>)}</div>}
    <Problem>{problem || error}</Problem>
    {!items.length ? <p class="field-hint warn-fg" role="status">{t('keyAddrNone')}</p> : !items.some(item => item.kind === 'domain') && <p class="field-hint">{t('keyAddrHome')}</p>}
  </Group>;
}

interface Props { draft: KeyDraft; set: (patch: Partial<KeyDraft>) => void; plan: KeyPlan; info: ApiAccess; errors: KeyErrors; port: number }
/** 名称、权限、允许的域名，给手机用时再加交给它的地址。 */
export function KeyFields({ draft, set, plan, info, errors, port }: Props) {
  const id = useId();
  return <div class="stack">
    <div class="entry-host field"><label for={id}>{t('keyName')}</label><input id={id} class="input" value={plan.shown} maxLength={40} autocomplete="off" placeholder={t(plan.phone ? 'keyNamePhone' : 'keyNameApp')}
      aria-invalid={errors.name ? true : undefined} onInput={e => set({ name: e.currentTarget.value })} /><Problem>{errors.name}</Problem></div>
    <div><span class="field-label">{t('keyScope')}</span><ScopePick value={plan.scope} onPick={scope => set({ scope })} best={plan.phone ? 'full' : undefined} />
      <p class="field-hint scope-never">{t('scopeNever')}</p><Warn show={plan.phone && plan.scope !== 'full'}>{t('scopeTooLow')}</Warn></div>
    <DomainFold values={draft.domains} onChange={domains => set({ domains })} open={draft.domainsOpen} onToggle={domainsOpen => set({ domainsOpen })} errors={errors.domains} keys={info.keys} port={port} />
    <Disclosure open={plan.phone}><PhoneAddrs plan={plan} info={info} set={set} draft={draft} error={errors.addrs} /></Disclosure>
  </div>;
}
