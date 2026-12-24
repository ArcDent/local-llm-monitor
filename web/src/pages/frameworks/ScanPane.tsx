import { useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { DiscoveredFramework, FrameworkProvider, FrameworkVersion } from '../../api/types';
import { t } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { formatComponents, frameworkName, parsePathList, reasonOf } from './shared';

const SOURCES = { framework_dir: 'frameworkDir', path: 'sourcePath', common_dir: 'commonDir', running: 'runningProcess' } as const;

interface RowProps {
  item: DiscoveredFramework;
  providers: FrameworkProvider[];
  registered?: Pick<FrameworkVersion, 'id' | 'version'>;
  onCreated: (created: FrameworkVersion) => void;
  reload: () => Promise<void>;
}

function CandidateRow({ item, providers, registered, onCreated, reload }: RowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [libs, setLibs] = useState((item.lib_paths ?? []).join('\n'));
  const row = useRef<HTMLDivElement>(null);
  const byRoot = item.install_kind === 'venv' || item.install_kind === 'bundle', path = byRoot ? (item.install_root || item.binary_path) : item.binary_path;
  const parts = byRoot ? formatComponents(item.components) : (item.lib_paths ?? []).join('，');
  useSmoothHeight(row, error);

  async function register() {
    setBusy(true);
    try {
      const created = byRoot
        ? await api.registerFramework({ framework: item.framework || 'llama.cpp', install_root: item.install_root || item.binary_path })
        : await api.registerFramework(item.binary_path, error ? parsePathList(libs) : item.lib_paths ?? []);
      setError('');
      // Merge the newly registered version locally before refreshing the list so a refresh failure never hides it.
      onCreated(created);
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }
  return <div ref={row} class="line-item" role="group" aria-label={path}>
    <div class="line-row">
      <div class="line-main"><span class="line-name">{[frameworkName(item.framework, providers), item.version].filter(Boolean).join(' ')}</span>
        <div class="line-sub"><span class="mono" title={item.real_path}>{path}</span>
          <span>{item.sources.map(source => t(SOURCES[source])).join('、')}</span>{parts && <span class="mono">{parts}</span>}</div></div>
      {registered ? <span class="soft line-end">{t('registered')} {registered.version}</span>
        : !error && <button type="button" class="btn" data-verb="add" disabled={busy} onClick={() => void register()}>{t(busy ? 'registering' : 'registerCandidate')}</button>}
    </div>
    {error && !registered && <div class="stack-sm row-alert">
      <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>
      {!byRoot && <label class="field">{t('candidateLibPaths')}
        <textarea class="textarea" disabled={busy} value={libs} onInput={e => setLibs(e.currentTarget.value)} /></label>}
      <div class="row"><button type="button" class="btn" disabled={busy} onClick={() => void register()}>{t('retryRegister')}</button></div>
    </div>}
  </div>;
}

/** 扫描本机。只查看文件和进程，不运行找到的程序。 */
export function ScanPane({ providers, frameworks, listReady, onCreated, reload }: {
  providers: FrameworkProvider[]; frameworks: FrameworkVersion[]; listReady: boolean; onCreated: (created: FrameworkVersion) => void; reload: () => Promise<void>;
}) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.discoverFrameworks>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useSmoothHeight(box, `${result?.candidates.length}|${error}`);

  async function scan() {
    setBusy(true);
    setError('');
    try {
      const discovered = await api.discoverFrameworks();
      await reload();
      setResult(discovered);
    } catch (err) {
      setResult(null);
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }
  return <div ref={box} class="stack">
    <p class="page-sub">{t('scanHint')}</p>
    <div class="row"><button type="button" class={`btn${result ? '' : ' primary'}`} data-verb="refresh" disabled={busy} onClick={() => void scan()}>
      {t(busy ? 'scanning' : result ? 'modelRescanButton' : 'scanFrameworks')}</button></div>
    {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    {result?.truncated && <div class="banner warn" role="status"><div class="banner-body">{t('scanPartial')}</div></div>}
    {result && (!result.candidates.length ? <p class="soft">{t('noCandidatesAny')}</p> : <div class="line-list">{result.candidates.map(item => {
      const itemFw = item.framework || 'llama.cpp';
      const paths = [item.binary_path, item.real_path, item.install_root].filter((p): p is string => Boolean(p));
      const registered = frameworks.find(fw => {
        if (item.registered_id && fw.id === item.registered_id) return true;
        if (item.install_kind === 'venv' || item.install_kind === 'bundle') {
          return fw.framework === itemFw && Boolean(item.install_root) &&
            (fw.install_root === item.install_root || (Boolean(fw.real_path) && fw.real_path === item.real_path));
        }
        return paths.includes(fw.binary_path) || Boolean(fw.real_path && paths.includes(fw.real_path));
      }) ?? (!listReady && item.registered ? { id: item.registered_id, version: item.registered_version } : undefined);
      return <CandidateRow key={`${itemFw}:${item.install_root || item.real_path}:${registered?.id ?? ''}`} item={item} providers={providers}
        registered={registered} onCreated={onCreated} reload={reload} />;
    })}</div>)}
  </div>;
}
