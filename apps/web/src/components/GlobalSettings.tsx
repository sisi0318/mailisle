import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bell, ChevronRight, Info, KeyRound, Network, RefreshCw, ShieldCheck } from 'lucide-react';
import { MAX_SESSION_DAYS, type GlobalProxySettings, type NotificationSettings as NotificationPreferences, type NotificationStatus, type OAuthClientSettings, type OAuthProvider, type SessionSettings, type SessionStatus, type UpdateSettings } from '@mail/shared';
import { api, json } from '../api';
import { Button, Modal } from './ui';
import { About, type AboutPage } from './About';
import { browserNotificationsEnabled, getWebPushEndpoint, notificationPermission, setBrowserNotifications, webPushSupported } from '../notifications';

type Page = 'home' | 'session' | 'proxy' | 'apps' | 'microsoft' | 'google' | 'updates' | 'notifications' | AboutPage;
const titles: Record<Page, string> = { home: '设置', session: '登录与会话', proxy: '网络代理', apps: '自定义授权应用', microsoft: 'Microsoft', google: 'Google', updates: '更新设置', notifications: '系统通知', about: '关于', license: '开源许可', components: '上游开源组件', disclaimer: '免责声明' };
const SESSION_PRESETS = [7, 30, 90, 365, 3650] as const;

function formatSessionDuration(days: number) {
  if (days === 3650) return '长期（10 年）';
  if (days === 365) return '1 年（365 天）';
  return `${days} 天`;
}

function formatExpiry(timestamp: number | null) {
  if (!timestamp) return '未知';
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(timestamp);
}

export function GlobalSettings({ onClose, onUpdates }: { onClose: () => void; onUpdates: () => void }) {
  const query = useQueryClient();
  const [page, setPage] = useState<Page>('home');
  const heading = useRef<HTMLHeadingElement>(null);
  const [saved, setSaved] = useState<{ page: Page; text: string }>();
  const sessionStatus = useQuery({ queryKey: ['session-settings'], queryFn: () => api<SessionStatus>('/settings/session') });
  const proxy = useQuery({ queryKey: ['global-proxy'], queryFn: () => api<GlobalProxySettings>('/settings/proxy') });
  const clients = useQuery({ queryKey: ['oauth-clients'], queryFn: () => api<OAuthClientSettings>('/oauth/clients') });
  const updates = useQuery({ queryKey: ['update-settings'], queryFn: () => api<UpdateSettings>('/settings/updates') });
  const [proxyInput, setProxyInput] = useState('');
  const [updateDraft, setUpdateDraft] = useState<UpdateSettings>();
  const updateValues = updateDraft ?? updates.data;
  const saveProxy = useMutation({ mutationFn: (value: string | null) => api<GlobalProxySettings>('/settings/proxy', json('PUT', { proxy: value })),
    onSuccess: data => { query.setQueryData(['global-proxy'], data); setProxyInput(''); setSaved({ page: 'proxy', text: data.configured ? '全局代理已保存。' : '全局代理已清除。' }); } });
  const saveClient = useMutation({ mutationFn: ({ provider, data }: { provider: OAuthProvider; data: { clientId: string; clientSecret?: string } | null }) => api<OAuthClientSettings>(`/oauth/clients/${provider}`, json('PUT', data)),
    onSuccess: (data, input) => { query.setQueryData(['oauth-clients'], data); setSaved({ page: input.provider, text: '设置已保存。已有邮箱需重新授权。' }); } });
  const saveUpdates = useMutation({ mutationFn: (settings: UpdateSettings) => api<UpdateSettings>('/settings/updates', json('PUT', settings)),
    onSuccess: data => { query.setQueryData(['update-settings'], data); void query.invalidateQueries({ queryKey: ['update-status'] }); setUpdateDraft(undefined); setSaved({ page: 'updates', text: '更新设置已保存。' }); } });
  const busy = saveProxy.isPending || saveClient.isPending || saveUpdates.isPending;
  const providerPage = page === 'google' || page === 'microsoft';
  const aboutChild = page === 'license' || page === 'components' || page === 'disclaimer';
  useEffect(() => { heading.current?.focus(); }, [page]);
  function navigate(next: Page) { setPage(next); saveProxy.reset(); saveClient.reset(); saveUpdates.reset(); }
  function submitClient(event: FormEvent<HTMLFormElement>, provider: OAuthProvider) {
    event.preventDefault(); const form = event.currentTarget; const data = new FormData(form);
    saveClient.mutate({ provider, data: { clientId: String(data.get('clientId') ?? '').trim(), clientSecret: String(data.get('clientSecret') ?? '') || undefined } },
      { onSuccess: () => { const secret = form.elements.namedItem('clientSecret'); if (secret instanceof HTMLInputElement) secret.value = ''; } });
  }
  return <Modal title="设置" className="global-settings" onClose={() => { if (!busy) onClose(); }}>
    {page !== 'home' && <nav className="settings-breadcrumb" aria-label="设置导航">
      <button disabled={busy} onClick={() => navigate(providerPage ? 'apps' : aboutChild ? 'about' : 'home')} aria-label="返回上一级"><ArrowLeft size={16} /></button>
      <button disabled={busy} onClick={() => navigate('home')}>设置</button><ChevronRight size={12} aria-hidden />
      {providerPage && <><button disabled={busy} onClick={() => navigate('apps')}>自定义授权应用</button><ChevronRight size={12} aria-hidden /></>}
      {aboutChild && <><button onClick={() => navigate('about')}>关于</button><ChevronRight size={12} aria-hidden /></>}
      <span aria-current="page">{titles[page]}</span>
    </nav>}
    <h3 ref={heading} tabIndex={-1} className={`settings-heading ${page === 'home' ? 'sr-only' : ''}`}>{page === 'home' ? '选择设置类别' : titles[page]}</h3>
    {page === 'home' && <div className="settings-menu">
      <button onClick={() => navigate('session')}><ShieldCheck size={21} /><span><strong>登录与会话</strong><small>{sessionStatus.data ? `${formatSessionDuration(sessionStatus.data.ttlDays)} · ${sessionStatus.data.sliding ? '自动续期' : '固定到期'}` : '有效时长、自动续期与在线设备'}</small></span><ChevronRight size={17} /></button>
      <button onClick={() => navigate('proxy')}><Network size={21} /><span><strong>网络代理</strong><small>{proxy.data?.configured ? '已设置全局代理' : '未设置'}</small></span><ChevronRight size={17} /></button>
      <button onClick={() => navigate('apps')}><KeyRound size={21} /><span><strong>自定义授权应用</strong><small>Microsoft、Google 授权设置</small></span><ChevronRight size={17} /></button>
      <button onClick={() => navigate('notifications')}><Bell size={21} /><span><strong>系统通知</strong><small>本机桌面弹窗与离线 Web 推送</small></span><ChevronRight size={17} /></button>
      <button onClick={() => navigate('updates')}><RefreshCw size={21} /><span><strong>更新设置</strong><small>检查频率、渠道与代理</small></span><ChevronRight size={17} /></button>
      <button onClick={() => navigate('about')}><Info size={21} /><span><strong>关于</strong><small>项目、开源许可与使用说明</small></span><ChevronRight size={17} /></button>
    </div>}
    {page === 'session' && <SessionSettingsPanel />}
    {(page === 'about' || aboutChild) && <About page={page as AboutPage} onNavigate={navigate} onUpdates={onUpdates} />}
    {page === 'notifications' && <NotificationSettings />}
    {page === 'apps' && <><p className="settings-intro">设置默认授权应用，单个邮箱也可独立配置。</p><div className="settings-menu">
      {(['microsoft', 'google'] as const).map(provider => <button key={provider} onClick={() => navigate(provider)}>
        <span className="settings-provider-mark" aria-hidden>{provider === 'microsoft' ? 'MS' : 'G'}</span><span><strong>{titles[provider]}</strong><small>{clients.data?.[provider].custom ? '已配置自定义应用' : '使用预置授权应用'}</small></span><ChevronRight size={17} />
      </button>)}
    </div></>}
    <div hidden={page !== 'proxy'}><form className="settings-form" onSubmit={event => { event.preventDefault(); saveProxy.mutate(proxyInput.trim()); }}>
      <fieldset className="form-fields" disabled={busy}>
        <p className="hint">{proxy.isPending ? '正在读取…' : proxy.error ? proxy.error.message : proxy.data?.display ? `当前代理：${proxy.data.display}` : '未设置，默认直接连接。'}</p>
        <label>全局代理地址<input value={proxyInput} onChange={event => setProxyInput(event.target.value)} placeholder="HTTP 或 SOCKS5 代理地址" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
        <p className="hint">供选择“继承全局”的邮箱使用。更新检查是否使用代理，可在更新设置中选择。</p>
        <div className="form-footer"><Button type="button" disabled={!proxy.data?.configured} onClick={() => saveProxy.mutate(null)}>清除代理</Button><Button type="submit" variant="primary" disabled={!proxyInput.trim()}>{saveProxy.isPending ? '正在应用…' : '保存代理'}</Button></div>
      </fieldset>
      {saveProxy.error && <p className="error" role="alert">{saveProxy.error.message}</p>}
    </form></div>
    {(['microsoft', 'google'] as const).map(provider => <div key={provider} hidden={page !== provider}>
      {!clients.data ? <p role="status">{clients.error?.message ?? '正在读取…'}</p> : <form className="settings-form" key={clients.data[provider].custom?.clientId ?? ''} onSubmit={event => submitClient(event, provider)}>
        <fieldset className="form-fields" disabled={busy}>
          <label>Client ID<input name="clientId" required defaultValue={clients.data[provider].custom?.clientId} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
          {provider === 'google' && <label>Client secret<input name="clientSecret" type="password" required={!clients.data[provider].custom?.hasSecret} placeholder={clients.data[provider].custom?.hasSecret ? '留空保留；更换 ID 时须重填' : ''} autoComplete="new-password" /></label>}
          {provider === 'microsoft' && <p className="hint">公共桌面客户端，无需 Client secret。回调地址请填 http://localhost。</p>}
          <a href={`/api/oauth/docs/${provider}`} target="_blank" rel="noreferrer">查看注册教程 ↗</a>
          <div className="form-footer"><Button type="button" disabled={!clients.data[provider].custom} onClick={() => saveClient.mutate({ provider, data: null })}>恢复预置值</Button><Button type="submit" variant="primary">{saveClient.isPending ? '正在保存…' : '保存'}</Button></div>
        </fieldset>
        {saveClient.error && <p className="error" role="alert">{saveClient.error.message}</p>}
      </form>}
    </div>)}
    <div hidden={page !== 'updates'}>{!updateValues ? <p role="status">{updates.error?.message ?? '正在读取…'}</p> : <form className="settings-form" onSubmit={event => { event.preventDefault(); saveUpdates.mutate(updateValues); }}>
      <fieldset className="form-fields" disabled={busy}>
        <label className="settings-switch"><span><strong>检查更新</strong><small>自动检查，不会自动安装</small></span><input type="checkbox" switch="" role="switch" checked={updateValues.enabled} onChange={event => setUpdateDraft({ ...updateValues, enabled: event.target.checked })} /></label>
        <label className="checkbox-label"><input type="checkbox" checked={updateValues.useGlobalProxy} onChange={event => setUpdateDraft({ ...updateValues, useGlobalProxy: event.target.checked })} />使用全局代理</label>
        {updateValues.useGlobalProxy && <p className="hint">{proxy.data?.configured ? `当前代理：${proxy.data.display}` : '未设置全局代理，将直接连接。'}</p>}
        <label>检查频率<select disabled={!updateValues.enabled} value={updateValues.frequency} onChange={event => setUpdateDraft({ ...updateValues, frequency: event.target.value as UpdateSettings['frequency'] })}>
          <option value="hourly">每小时</option><option value="daily">每天</option><option value="weekly">每周</option><option value="on-open">每次打开网页</option>
        </select></label>
        <label>检查渠道<select value={updateValues.channel} onChange={event => setUpdateDraft({ ...updateValues, channel: event.target.value as UpdateSettings['channel'] })}>
          <option value="stable">正式版</option><option value="ci">CI 版</option><option value="source">源码提交</option>
        </select></label>
        {updateValues.channel !== 'stable' && <p className="hint">{updateValues.channel === 'ci' ? '检查 GitHub 预发布版本，可能不稳定。' : '检查 main 分支的最新提交。'}</p>}
        <div className="form-footer"><Button type="button" onClick={onUpdates}>查看版本与更新</Button><Button variant="primary" type="submit">{saveUpdates.isPending ? '正在保存…' : '保存设置'}</Button></div>
      </fieldset>
      {saveUpdates.error && <p className="error" role="alert">{saveUpdates.error.message}</p>}
    </form>}</div>
    {saved?.page === page && <p className="settings-saved" role="status">{saved.text}</p>}
  </Modal>;
}

function NotificationSettings() {
  const query = useQueryClient();
  const status = useQuery({ queryKey: ['notification-settings'], queryFn: () => api<NotificationStatus>('/settings/notifications') });
  const proxy = useQuery({ queryKey: ['global-proxy'], queryFn: () => api<GlobalProxySettings>('/settings/proxy') });
  const [browserEnabled, setBrowserEnabled] = useState(browserNotificationsEnabled);
  const [permission, setPermission] = useState(notificationPermission);
  const [pushEndpoint, setPushEndpoint] = useState<string | null>(null);
  const [browserPending, setBrowserPending] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const saveServer = useMutation({
    mutationFn: (next: NotificationPreferences) => api<NotificationStatus>('/settings/notifications', json('PUT', next)),
    onSuccess: data => {
      query.setQueryData(['notification-settings'], data);
      setError('');
      setMessage('通知设置已保存。');
    },
    onError: err => { setMessage(''); setError((err as Error).message); },
  });

  const sendTest = useMutation({
    mutationFn: (channel: 'desktop' | 'webpush') => api<{ sent: number; removed: number; failed: number }>('/notifications/test', json('POST', { channel })),
    onSuccess: (res, channel) => {
      setError('');
      setMessage(channel === 'desktop' ? '已发送本机桌面测试通知，请查看系统右下角。' : `已向 ${res.sent} 台已订阅设备发送测试推送。`);
      void query.invalidateQueries({ queryKey: ['notification-settings'] });
    },
    onError: err => { setMessage(''); setError((err as Error).message); },
  });

  useEffect(() => {
    const refresh = () => {
      setBrowserEnabled(browserNotificationsEnabled());
      setPermission(notificationPermission());
      void getWebPushEndpoint().then(setPushEndpoint);
    };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('storage', refresh); };
  }, []);

  function updateServer(patch: Partial<NotificationPreferences>) {
    if (!status.data) return;
    const { desktopEnabled, webPushEnabled, showDetails, useGlobalProxy } = status.data;
    saveServer.mutate({ desktopEnabled, webPushEnabled, showDetails, useGlobalProxy, ...patch });
  }

  async function toggleBrowser() {
    setBrowserPending(true);
    setError('');
    setMessage('');
    try {
      const result = await setBrowserNotifications(!browserEnabled, status.data?.vapidPublicKey);
      setBrowserEnabled(result.enabled);
      setPushEndpoint(await getWebPushEndpoint());
      void query.invalidateQueries({ queryKey: ['notification-settings'] });
      if (result.pushWarning) setMessage(result.pushWarning);
      else if (result.enabled) setMessage(result.webPushActive ? '已启用浏览器通知与离线 Web 推送，关闭网页后也可接收。' : '已启用浏览器通知（保持网页打开时生效）。');
      else setMessage('已关闭当前浏览器的通知与 Web 推送。');
    } catch {
      setError('无法修改通知权限，请在浏览器的网站设置中检查通知权限。');
    } finally {
      setPermission(notificationPermission());
      setBrowserPending(false);
    }
  }

  if (status.isPending) return <p role="status">正在读取通知设置…</p>;
  if (status.error || !status.data) return <p className="error" role="alert">{status.error?.message ?? '无法读取通知设置'}</p>;

  const data = status.data;
  const busy = saveServer.isPending || sendTest.isPending || browserPending;
  const pushSupported = webPushSupported();

  return <div className="settings-form">
    <p className="settings-intro">支持「本机原生桌面通知」和「离线 Web 推送（Web Push）」两种方式，关闭网页后也能在系统右下角收到新邮件提醒。</p>

    <fieldset className="form-fields" disabled={busy}>
      <legend>通知内容</legend>
      <label className="settings-switch">
        <span><strong>显示发件人与邮件主题</strong><small>关闭后仅显示“收到 N 封新的未读邮件”以保护隐私</small></span>
        <input type="checkbox" switch="" role="switch" checked={data.showDetails} onChange={event => updateServer({ showDetails: event.target.checked })} />
      </label>
    </fieldset>

    <fieldset className="form-fields" disabled={busy}>
      <legend>本机桌面通知（服务端直推）</legend>
      <label className="settings-switch">
        <span><strong>启用本机系统通知</strong><small>由信屿后台直接弹出系统右下角通知，完全不依赖浏览器或 HTTPS</small></span>
        <input type="checkbox" switch="" role="switch" checked={data.desktopEnabled} disabled={!data.desktopSupported} onChange={event => updateServer({ desktopEnabled: event.target.checked })} />
      </label>
      {!data.desktopSupported && <p className="hint">当前服务端运行在无桌面环境（如容器/无图形界面的 Linux），不支持本机桌面弹窗，请使用下方 Web 推送。</p>}
      <div className="button-row">
        <Button type="button" disabled={!data.desktopSupported || busy} onClick={() => sendTest.mutate('desktop')}>
          {sendTest.isPending && sendTest.variables === 'desktop' ? '正在发送…' : '发送测试桌面通知'}
        </Button>
      </div>
    </fieldset>

    <fieldset className="form-fields" disabled={busy}>
      <legend>浏览器与离线 Web 推送</legend>
      <label className="settings-switch">
        <span><strong>服务端推送到已订阅浏览器</strong><small>当前已订阅设备：{data.pushSubscriptionCount} 台（支持 Edge/Chrome/Firefox 与手机 PWA）</small></span>
        <input type="checkbox" switch="" role="switch" checked={data.webPushEnabled} onChange={event => updateServer({ webPushEnabled: event.target.checked })} />
      </label>
      <label className="checkbox-label">
        <input type="checkbox" checked={data.useGlobalProxy} onChange={event => updateServer({ useGlobalProxy: event.target.checked })} />
        Web 推送使用全局代理（Chrome 走 Google FCM 时建议开启）
      </label>
      {data.useGlobalProxy && <p className="hint">{proxy.data?.configured ? `当前全局代理：${proxy.data.display}` : '全局未设置代理，将直接连接推送服务器。'}</p>}
      {permission === 'unavailable' && <p className="hint">浏览器通知与 Web 推送需要通过 HTTPS 或本机地址（localhost / 127.0.0.1）打开信屿。</p>}
      {permission === 'denied' && <p className="hint">此网站的通知已被浏览器阻止，请在浏览器地址栏或网站设置中允许通知。</p>}
      {browserEnabled && permission === 'granted' && (
        <p className="hint">{pushEndpoint ? '当前浏览器已激活离线 Web 推送（关闭网页后若浏览器在后台运行也可收到）。' : pushSupported ? '当前浏览器已开启在线通知，尚未建立离线 Web 推送订阅（可重新关闭再开启重试）。' : '当前浏览器不支持 PushManager，仅保持网页打开时生效。'}</p>
      )}
      <div className="button-row">
        <Button type="button" variant={browserEnabled ? 'secondary' : 'primary'} disabled={busy || (!browserEnabled && (permission === 'denied' || permission === 'unavailable'))} onClick={() => { void toggleBrowser(); }}>
          {browserPending ? '正在处理…' : browserEnabled ? '关闭本浏览器通知' : '启用本浏览器通知与推送'}
        </Button>
        <Button type="button" disabled={busy || data.pushSubscriptionCount === 0} onClick={() => sendTest.mutate('webpush')}>
          {sendTest.isPending && sendTest.variables === 'webpush' ? '正在推送…' : '发送测试推送'}
        </Button>
      </div>
    </fieldset>

    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="settings-saved" role="status">{message}</p>}
  </div>;
}

function parseCustomDays(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_SESSION_DAYS ? parsed : null;
}

function SessionSettingsPanel() {
  const query = useQueryClient();
  const status = useQuery({ queryKey: ['session-settings'], queryFn: () => api<SessionStatus>('/settings/session') });
  const customInputRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<string>();
  const [customDays, setCustomDays] = useState<string>();
  const [sliding, setSliding] = useState<boolean>();
  const [daysError, setDaysError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const data = status.data;
  const isPreset = (days: number) => (SESSION_PRESETS as readonly number[]).includes(days);
  const currentMode = mode ?? (data ? (isPreset(data.ttlDays) ? String(data.ttlDays) : 'custom') : '7');
  const currentCustomDays = customDays ?? (data ? String(data.ttlDays) : '30');
  const currentSliding = sliding ?? data?.sliding ?? true;
  const effectiveDays = currentMode === 'custom' ? parseCustomDays(currentCustomDays) : Number(currentMode);

  const save = useMutation({
    mutationFn: (next: SessionSettings) => api<SessionStatus>('/settings/session', json('PUT', next)),
    onSuccess: updated => {
      query.setQueryData(['session-settings'], updated);
      void query.invalidateQueries({ queryKey: ['session'] });
      setMode(undefined);
      setCustomDays(undefined);
      setSliding(undefined);
      setDaysError('');
      setError('');
      setMessage('会话设置已保存，当前登录凭证已按新时长刷新。');
    },
    onError: err => { setMessage(''); setError((err as Error).message); },
  });

  const refreshNow = useMutation({
    mutationFn: () => api<SessionStatus>('/sessions/refresh', json('POST', {})),
    onSuccess: updated => {
      query.setQueryData(['session-settings'], updated);
      void query.invalidateQueries({ queryKey: ['session'] });
      setError('');
      setMessage(`已立即刷新当前登录凭证，新的到期时间：${formatExpiry(updated.currentExpiresAt)}。`);
    },
    onError: err => { setMessage(''); setError((err as Error).message); },
  });

  const revokeOthers = useMutation({
    mutationFn: () => api<{ revoked: number; status: SessionStatus }>('/sessions/revoke-others', json('POST', {})),
    onSuccess: result => {
      query.setQueryData(['session-settings'], result.status);
      setError('');
      setMessage(result.revoked > 0 ? `已下线 ${result.revoked} 个其他设备会话。` : '当前没有其他在线设备。');
    },
    onError: err => { setMessage(''); setError((err as Error).message); },
  });

  if (status.isPending) return <p role="status">正在读取会话设置…</p>;
  if (status.error || !data) return <p className="error" role="alert">{status.error?.message ?? '无法读取会话设置'}</p>;

  const busy = save.isPending || refreshNow.isPending || revokeOthers.isPending;

  function validateCustomField(raw: string) {
    if (parseCustomDays(raw) === null) {
      setDaysError(`请输入 1 到 ${MAX_SESSION_DAYS} 之间的整数天数。`);
      return false;
    }
    setDaysError('');
    return true;
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setMessage('');
    if (currentMode === 'custom') {
      if (!validateCustomField(currentCustomDays)) {
        customInputRef.current?.focus();
        return;
      }
    }
    const ttlDays = currentMode === 'custom' ? parseCustomDays(currentCustomDays)! : Number(currentMode);
    save.mutate({ ttlDays, sliding: currentSliding });
  }

  return <div className="settings-form">
    <p className="settings-intro">自定义网页登录凭证的有效时长与自动续期策略。也可在 .env 中通过 MAIL_SESSION_DAYS 设置初始默认天数。</p>
    <form className="settings-form" onSubmit={handleSubmit} noValidate>
      <fieldset className="form-fields" disabled={busy}>
        <legend>登录有效期与续期</legend>
        <div className="field-group">
          <label htmlFor="session-duration">登录有效时长</label>
          <select id="session-duration" name="durationPreset" value={currentMode} onChange={event => {
            const next = event.target.value;
            setMode(next);
            setDaysError('');
            if (next === 'custom' && customDays === undefined) setCustomDays(String(data.ttlDays));
          }}>
            <option value="7">7 天（默认）</option>
            <option value="30">30 天</option>
            <option value="90">90 天</option>
            <option value="365">1 年（365 天）</option>
            <option value="3650">长期（10 年）</option>
            <option value="custom">自定义天数</option>
          </select>
        </div>

        {currentMode === 'custom' && <div className="field-group">
          <label htmlFor="session-custom-days">自定义有效天数</label>
          <input
            ref={customInputRef}
            id="session-custom-days"
            name="ttlDays"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            enterKeyHint="done"
            value={currentCustomDays}
            aria-invalid={daysError ? 'true' : undefined}
            aria-describedby={daysError ? 'session-days-error session-days-hint' : 'session-days-hint'}
            onChange={event => { setCustomDays(event.target.value); if (daysError) setDaysError(''); }}
            onBlur={event => { validateCustomField(event.target.value); }}
            placeholder="例如 180"
          />
          <p id="session-days-hint" className="hint">可填写 1–{MAX_SESSION_DAYS} 天。</p>
          {daysError && <p id="session-days-error" className="error" role="alert">{daysError}</p>}
        </div>}

        <label className="settings-switch">
          <span><strong>滑动即时续期</strong><small>活跃使用时自动顺延到期时间并刷新浏览器 Cookie，只要常用即不会掉登录</small></span>
          <input type="checkbox" name="sliding" switch="" role="switch" checked={currentSliding} onChange={event => setSliding(event.target.checked)} />
        </label>

        {effectiveDays !== null && effectiveDays > 400 && !currentSliding && (
          <p className="hint">提示：主流浏览器限制单次 Cookie 最长保留 400 天；超过 400 天建议开启「滑动即时续期」，以便活跃时持续刷新浏览器凭证。</p>
        )}

        <div className="form-footer">
          <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? '正在保存…' : '保存会话设置'}</Button>
        </div>
      </fieldset>
    </form>

    <fieldset className="form-fields" disabled={busy}>
      <legend>当前登录与在线设备</legend>
      <p className="hint">当前凭证到期时间：<strong>{formatExpiry(data.currentExpiresAt)}</strong></p>
      <p className="hint">当前活跃登录会话：<strong>{data.activeCount}</strong> 个（包含本浏览器）</p>
      <div className="button-row">
        <Button type="button" disabled={busy} onClick={() => refreshNow.mutate()}>
          {refreshNow.isPending ? '正在刷新…' : '立即刷新当前凭证'}
        </Button>
        <Button type="button" variant="danger" disabled={busy || data.activeCount <= 1} onClick={() => revokeOthers.mutate()}>
          {revokeOthers.isPending ? '正在处理…' : '下线其他设备'}
        </Button>
      </div>
    </fieldset>

    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="settings-saved" role="status">{message}</p>}
  </div>;
}
