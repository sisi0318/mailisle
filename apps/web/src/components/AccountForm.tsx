import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { accountSchema, accountUpdateSchema, agentlyStartSchema, detectProvider, providerPresets, type AccountInput, type AccountSettings, type AccountUpdate, type AccountVerification, type AgentlyProgress, type AgentlyStart, type AutoConfig } from '@mail/shared';
import { api, json } from '../api';
import { describeIssues } from '../format';
import { Button, Modal } from './ui';
import { oauthStartSchema, type OAuthStarted, type OAuthStart, type OAuthClientSettings, type GlobalProxySettings, type ProxyMode } from '@mail/shared';
import { OAuthAuthorization, OAuthClientFields } from './OAuth';
import { AgentlyAuthorization } from './AgentlyAuth';

const labels = {
  receiveEnabled: '邮箱用途', sendEnabled: '邮箱用途',
  name: '显示名称', email: '邮箱地址', proxy: '代理地址', sentCopy: '已发送副本',
  'imap.host': 'IMAP 服务器', 'imap.port': 'IMAP 端口', 'imap.security': 'IMAP 加密方式', 'imap.user': 'IMAP 登录名', 'imap.password': '密码',
  'smtp.host': 'SMTP 服务器', 'smtp.port': 'SMTP 端口', 'smtp.security': 'SMTP 加密方式', 'smtp.user': 'SMTP 登录名', 'smtp.password': '发信密码',
};

export function AccountForm({ accountId, onClose, onSaved }: { accountId?: string; onClose: () => void; onSaved?: (id: string) => void }) {
  const settings = useQuery({ queryKey: ['account-settings', accountId], queryFn: () => api<AccountSettings>(`/accounts/${accountId}`), enabled: !!accountId, staleTime: Infinity, refetchOnWindowFocus: false });
  if (accountId && !settings.data) return <Modal title="邮箱设置" onClose={onClose}>
    {settings.error ? <p role="alert" className="error">{settings.error.message}</p> : <p className="loading">正在读取设置…</p>}
  </Modal>;
  return <AccountEditor key={accountId ?? 'new'} accountId={accountId} settings={settings.data} onClose={onClose} onSaved={onSaved} />;
}

function AccountEditor({ accountId, settings, onClose, onSaved }: { accountId?: string; settings?: AccountSettings; onClose: () => void; onSaved?: (id: string) => void }) {
  const query = useQueryClient();
  const [error, setError] = useState('');
  const [email, setEmail] = useState(settings?.email ?? '');
  const [providerId, setProviderId] = useState(settings?.protocol === 'agently' ? 'agently' : settings ? 'custom' : 'auto');
  const [serversOpen, setServersOpen] = useState<boolean | null>(settings ? false : null);
  const [discovered, setDiscovered] = useState<AutoConfig | null>(null);
  const [discoveryVersion, setDiscoveryVersion] = useState(0);
  const [proxyMode, setProxyMode] = useState<ProxyMode>(settings?.proxyMode ?? (settings?.proxyDisplay ? 'custom' : 'global'));
  const globalProxy = useQuery({ queryKey: ['global-proxy'], queryFn: () => api<GlobalProxySettings>('/settings/proxy') });
  const [receiveEnabled, setReceiveEnabled] = useState(settings?.receiveEnabled ?? true);
  const [sendEnabled, setSendEnabled] = useState(settings?.sendEnabled ?? true);
  const [authMode, setAuthMode] = useState(settings?.oauth ? 'oauth' : settings ? 'password' : 'auto');
  const [clientSource, setClientSource] = useState(settings?.oauth ? 'saved' : 'automatic');
  const [authorization, setAuthorization] = useState<OAuthStarted | null>(null);
  const [agentlyAuth, setAgentlyAuth] = useState<AgentlyProgress | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const verificationRequest = useRef<AbortController | null>(null);
  const detected = detectProvider(email);
  const provider = providerId === 'auto' ? detected : providerPresets.find(item => item.id === providerId);
  const preset = providerId === 'discovered' ? discovered : provider;
  const providerHints = provider ?? (providerId === 'discovered' ? providerPresets.find(item => item.imap.host === discovered?.imap.host && item.smtp.host === discovered?.smtp.host) : undefined);
  const isAgently = settings?.protocol === 'agently' || provider?.id === 'agently';
  const oauthProvider = isAgently ? undefined
    : provider?.id === 'gmail' || (providerId === 'discovered' && discovered?.imap.host === 'imap.gmail.com') ? 'google'
    : ['outlook', 'microsoft365'].includes(provider?.id ?? '') || (providerId === 'discovered' && discovered?.imap.host === 'outlook.office365.com') ? 'microsoft' : settings?.oauth?.provider;
  const useOAuth = !!oauthProvider && (authMode !== 'password' || !!preset?.requiresOAuth);
  const blocked = !isAgently && !!preset?.requiresOAuth && !oauthProvider;
  const clients = useQuery({ queryKey: ['oauth-clients'], queryFn: () => api<OAuthClientSettings>('/oauth/clients'), enabled: useOAuth });
  const start = useMutation({ mutationFn: (input: OAuthStart) => api<OAuthStarted>('/oauth/start', json('POST', input)), onSuccess: setAuthorization });
  const startAgently = useMutation({ mutationFn: (input: AgentlyStart) => api<AgentlyProgress>('/agently/start', json('POST', input)), onSuccess: setAgentlyAuth });
  useEffect(() => () => { if (authorization) void api(`/oauth/sessions/${authorization.id}`, json('DELETE', {})).catch(() => {}); }, [authorization]);
  useEffect(() => () => { if (agentlyAuth) void api(`/agently/sessions/${agentlyAuth.id}`, json('DELETE', {})).catch(() => {}); }, [agentlyAuth]);
  function saved(id: string) { query.removeQueries({ queryKey: ['account-settings', accountId] }); void query.invalidateQueries(); onSaved?.(id); onClose(); }
  const save = useMutation({ mutationFn: (input: AccountInput | AccountUpdate) => api<{ id?: string }>(accountId ? `/accounts/${accountId}` : '/accounts', json(accountId ? 'PUT' : 'POST', input)),
    onSuccess: result => { const id = accountId ?? result.id; if (id) saved(id); } });
  const verify = useMutation({ mutationFn: ({ input, signal }: { input: AccountUpdate; signal: AbortSignal }) => api<AccountVerification>(`/accounts/${accountId}/verify`, { ...json('POST', input), signal }) });
  const busy = save.isPending || start.isPending || startAgently.isPending;
  useEffect(() => () => { verificationRequest.current?.abort(); }, []);
  function cancelVerification() { verificationRequest.current?.abort(); verificationRequest.current = null; verify.reset(); }
  const discover = useMutation({ mutationFn: (address: string) => api<{ config: AutoConfig | null }>('/autoconfig', json('POST', { email: address.trim() })),
    onSuccess: ({ config }, address) => {
      if (email.trim().toLowerCase() !== address.trim().toLowerCase()) return;
      if (!config) { setError('没有找到支持加密连接的 IMAP/SMTP 配置，请手动填写。'); return; }
      setDiscovered(config); setDiscoveryVersion(version => version + 1); setProviderId('discovered'); setServersOpen(true); setError(''); save.reset();
    } });
  function submit(element: HTMLFormElement, action: 'save' | 'verify' | 'authorize' | 'connect') {
    const form = new FormData(element);
    save.reset(); cancelVerification(); start.reset(); startAgently.reset();
    const value = (key: string) => String(form.get(key) ?? '').trim();
    if (isAgently && (action === 'authorize' || action === 'connect')) {
      const parsed = agentlyStartSchema.safeParse({
        accountId,
        name: value('name') || undefined,
        receiveEnabled,
        sendEnabled,
        proxyMode,
        proxy: proxyMode === 'custom' ? value('proxy') || undefined : undefined,
      });
      if (!parsed.success) { setError(describeIssues(parsed.error.issues, labels)); return; }
      setError('');
      startAgently.mutate(parsed.data);
      return;
    }
    const password = String(form.get('password') ?? '');
    const server = (protocol: 'imap' | 'smtp') => isAgently
      ? { host: 'api.agent.qq.com', port: 443, security: 'tls', user: settings?.email || value('email') || 'agently', password: undefined }
      : { host: value(`${protocol}Host`), port: Number(value(`${protocol}Port`)), security: value(`${protocol}Security`),
          user: value(`${protocol}User`) || value('email'), password: String(form.get(`${protocol}Password`) || password) || (accountId ? undefined : '') };
    const account = { name: value('name') || preset?.name || settings?.email || value('email'), email: isAgently && settings?.email ? settings.email : value('email'), receiveEnabled, sendEnabled,
      imap: server('imap'), smtp: server('smtp'), proxyMode, proxy: proxyMode === 'custom' ? value('proxy') || undefined : undefined, sentCopy: isAgently ? 'server' : value('sentCopy') };
    const focusInvalid = (issues: { path: PropertyKey[] }[]) => {
      const [head, tail] = issues[0]?.path ?? [];
      const fieldName = head === 'imap' || head === 'smtp'
        ? `${String(head)}${String(tail ?? '').replace(/^[a-z]/, ch => ch.toUpperCase())}`
        : head === 'client' ? `oauth${String(tail ?? '').replace(/^[a-z]/, ch => ch.toUpperCase())}`
        : head === 'account' ? 'email' : String(head ?? '');
      requestAnimationFrame(() => {
        const control = fieldName ? element.elements.namedItem(fieldName) : null;
        if (control instanceof HTMLElement) control.focus();
      });
    };
    if (useOAuth && oauthProvider && (action === 'authorize' || action === 'connect')) {
      const source = clientSource === 'automatic' ? clients.data?.[oauthProvider].custom ? 'global' : 'preset' : clientSource;
      const parsed = oauthStartSchema.safeParse({ account, accountId, provider: oauthProvider,
        client: { source, ...(source === 'custom' ? { clientId: value('oauthClientId'), clientSecret: String(form.get('oauthClientSecret') ?? '') || undefined } : {}) } });
      if (!parsed.success) { setServersOpen(true); setError(describeIssues(parsed.error.issues, labels)); focusInvalid(parsed.error.issues); return; }
      setError(''); start.mutate(parsed.data); return;
    }
    const parsed = (accountId ? accountUpdateSchema : accountSchema).safeParse(account);
    if (!parsed.success) { setServersOpen(true); setError(describeIssues(parsed.error.issues, labels)); focusInvalid(parsed.error.issues); return; }
    setError('');
    if (action === 'verify') {
      const controller = new AbortController();
      verificationRequest.current = controller;
      verify.mutate({ input: parsed.data, signal: controller.signal });
    } else save.mutate(parsed.data);
  }
  const presetKey = `${providerId}:${preset?.name ?? ''}:${providerId === 'discovered' ? discoveryVersion : 0}`;
  const proxyFields = <>
    <label>代理方式<select value={proxyMode} onChange={event => setProxyMode(event.target.value as ProxyMode)}>
      <option value="global">继承全局设置</option><option value="custom">独立代理</option><option value="direct">不使用代理</option>
    </select></label>
    {proxyMode === 'global' && <p className="hint">{globalProxy.isPending ? '正在读取全局代理…' : globalProxy.error ? globalProxy.error.message
      : globalProxy.data?.display ? `当前全局代理：${globalProxy.data.display}` : '全局未设置代理，将直接连接。'}</p>}
    <label style={proxyMode !== 'custom' ? { display: 'none' } : undefined}>独立代理地址<input name="proxy" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={settings?.proxyDisplay ? `留空保留 ${settings.proxyDisplay}` : 'http://127.0.0.1:7890 或 socks5://127.0.0.1:1080'} /></label>
  </>;
  const inSubflow = !!(authorization || agentlyAuth);
  return <Modal title={accountId ? '邮箱设置' : '连接邮箱'} dismissible={false} onClose={() => { if (!busy && !authorizing) { cancelVerification(); onClose(); } }} wide>
    {authorization && <OAuthAuthorization session={authorization} onSaved={saved} onBusy={setAuthorizing} onCancel={() => { setAuthorization(null); start.reset(); }} />}
    {agentlyAuth && <AgentlyAuthorization session={agentlyAuth} onSaved={saved} onBusy={setAuthorizing} onCancel={() => { setAgentlyAuth(null); startAgently.reset(); }} />}
    <form onSubmit={event => { event.preventDefault(); submit(event.currentTarget, accountId ? 'save' : 'connect'); }} onChange={cancelVerification} className="account-form" noValidate style={inSubflow ? { display: 'none' } : undefined}><fieldset className="form-fields" disabled={busy}>
      <div className="form-grid"><label>邮箱地址<input name="email" type="email" autoComplete="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} required={!isAgently} readOnly={isAgently && !!accountId} autoFocus={!isAgently} value={email} onChange={event => setEmail(event.target.value)} placeholder={isAgently ? '授权后自动识别' : 'you@example.com'} /></label><label>显示名称（选填）<input name="name" defaultValue={settings?.name} placeholder={preset?.name ?? '例如：工作邮箱'} /></label></div>
      <div className="account-channels" role="group" aria-label="邮箱用途">
        <label className="checkbox-label"><input type="checkbox" checked={receiveEnabled} onChange={event => setReceiveEnabled(event.target.checked)} />收信</label>
        <label className="checkbox-label"><input type="checkbox" checked={sendEnabled} onChange={event => setSendEnabled(event.target.checked)} />发信</label>
      </div>
      {!(accountId && settings?.protocol === 'agently') && <label>邮箱服务商<select value={providerId} onChange={event => { setProviderId(event.target.value); setServersOpen(null); setError(''); save.reset(); setAuthMode(settings?.oauth ? 'oauth' : 'auto'); setClientSource('automatic'); }}>
        <option value="auto">自动识别{detected ? `：${detected.name}` : ''}</option>{providerPresets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        {discovered && <option value="discovered">在线配置：{discovered.name}</option>}<option value="custom">其他（手动填写服务器）</option>
      </select></label>}
      {isAgently ? (
        <div className="provider-note">
          <strong>QQ Agent 邮箱（agent.qq.com）</strong>
          <p>{providerHints?.hint ?? '通过 agent.qq.com 网页完成设备授权即可收发邮件。'}</p>
          {accountId && settings?.agently?.aliasId && <p>当前别名 ID：{settings.agently.aliasId}</p>}
          <a href="https://agent.qq.com/" target="_blank" rel="noreferrer">打开 Agent Mail 管理端 ↗</a>
        </div>
      ) : (
        <div className="discovery-row"><Button type="button" onClick={() => discover.mutate(email)} disabled={!email || discover.isPending}>{discover.isPending ? '正在查询…' : '在线查找服务器'}</Button>{providerHints && <a className="link-button" href={providerHints.helpUrl} target="_blank" rel="noreferrer">服务商帮助 ↗</a>}</div>
      )}
      {blocked && <p className="error" role="alert">此服务商的 OAuth 暂不支持。</p>}
      {!useOAuth && !isAgently && !blocked && <label>{providerHints?.passwordLabel ?? '密码或授权码'}{accountId && '（留空不改）'}<input name="password" type="password" autoComplete="new-password" required={!accountId} placeholder={accountId ? '同时更新收发信密码，发信可下方另填' : ''} /></label>}
      {/* Google, Microsoft and Agently expose proxy selection upfront. */}
      {(oauthProvider || isAgently) && proxyFields}
      {isAgently && accountId && (
        <div className="account-oauth-settings">
          <h3>设备授权</h3>
          <div><Button type="button" onClick={event => submit(event.currentTarget.form!, 'authorize')}>重新授权 QQ Agent 邮箱</Button></div>
        </div>
      )}
      {!isAgently && <details className="advanced" open={serversOpen ?? !preset} onToggle={event => { const next = event.currentTarget.open; if (next !== (serversOpen ?? !preset)) setServersOpen(next); }}>
        <summary>高级设置{preset && <span>已按 {preset.name} 填好</span>}</summary>
        <div className="form-grid" key={presetKey} style={!receiveEnabled || !sendEnabled ? { gridTemplateColumns: '1fr' } : undefined}>{(['imap', 'smtp'] as const).map(protocol => {
          const server = preset?.[protocol] ?? settings?.[protocol];
          const user = providerId === 'discovered' ? discovered?.[protocol].user : !preset ? settings?.[protocol].user : '';
          return <fieldset key={protocol} style={!(protocol === 'imap' ? receiveEnabled : sendEnabled) ? { display: 'none' } : undefined}><legend>{protocol === 'imap' ? '收信（IMAP）' : '发信（SMTP）'}</legend>
            <label>服务器<input name={`${protocol}Host`} autoCapitalize="none" autoCorrect="off" spellCheck={false} required defaultValue={server?.host ?? ''} placeholder={`${protocol}.example.com`} /></label>
            <div className="server-options"><label>端口<input name={`${protocol}Port`} type="number" min={1} max={65535} required defaultValue={server?.port ?? (protocol === 'imap' ? 993 : 465)} /></label><label>加密<select name={`${protocol}Security`} defaultValue={server?.security ?? 'tls'}><option value="tls">TLS</option><option value="starttls">STARTTLS</option><option value="plain">不加密（仅本机）</option></select></label></div>
            <label>登录名（选填）<input name={`${protocol}User`} autoCapitalize="none" autoCorrect="off" spellCheck={false} defaultValue={user} placeholder="默认用邮箱地址" /></label>
            {protocol === 'smtp' && !useOAuth && <label>独立发信密码（选填）<input name="smtpPassword" type="password" autoComplete="new-password" placeholder={accountId ? '留空保留或随上栏更新' : '默认同上'} /></label>}
          </fieldset>;
        })}</div>
        <label style={!receiveEnabled || !sendEnabled ? { display: 'none' } : undefined}>已发送的邮件<select name="sentCopy" key={presetKey} defaultValue={preset?.sentCopy ?? settings?.sentCopy ?? 'append'}><option value="append">由本应用存入“已发送”（多数邮箱）</option><option value="server">服务商会自动保存（Gmail、Outlook）</option></select></label>
        {!oauthProvider && proxyFields}
        {oauthProvider === 'google' && !settings?.oauth && <label>登录方式<select value={useOAuth ? 'oauth' : 'password'} onChange={event => setAuthMode(event.target.value)}><option value="oauth">Google OAuth 登录</option><option value="password">应用专用密码</option></select></label>}
        {useOAuth && oauthProvider && <div className="account-oauth-settings">
          <h3>OAuth 授权</h3>
          <OAuthClientFields provider={oauthProvider} source={clientSource} onSource={setClientSource} saved={settings?.oauth?.client} clients={clients.data} />
          {accountId && <div><Button type="button" disabled={!clients.data} onClick={event => submit(event.currentTarget.form!, 'authorize')}>{settings?.oauth ? '重新授权' : '使用 OAuth 授权'}</Button></div>}
        </div>}
      </details>}
    </fieldset>
    {(error || save.error || verify.error || discover.error || start.error || startAgently.error || clients.error) && <p className="error" role="alert">{error || save.error?.message || verify.error?.message || discover.error?.message || start.error?.message || startAgently.error?.message || clients.error?.message}</p>}
    {verify.data && <div className="connection-check" role="status">
      {(['imap', 'smtp'] as const).map(protocol => <p key={protocol} className={`connection-check-${verify.data[protocol].status}`}><strong>{isAgently ? (protocol === 'imap' ? '收信通道' : '发信通道') : (protocol === 'imap' ? '收信（IMAP）' : '发信（SMTP）')}：</strong>{verify.data[protocol].status === 'success' ? '连接正常' : verify.data[protocol].status === 'disabled' ? '未开启' : verify.data[protocol].error}</p>)}
    </div>}
    <div className="form-footer account-form-actions">
      <div className="button-row">{accountId && <Button type="button" disabled={busy} onClick={event => { if (verify.isPending) cancelVerification(); else submit(event.currentTarget.form!, 'verify'); }}>{verify.isPending ? '取消校验' : '校验连接'}</Button>}
      <Button type="submit" variant="primary" disabled={busy || (!accountId && (blocked || (useOAuth && !clients.data)))}>{save.isPending ? '正在保存…' : (start.isPending || startAgently.isPending) ? '正在处理…' : accountId ? '保存设置' : blocked ? '暂不支持' : isAgently ? '开始 QQ Agent 授权' : useOAuth ? '开始 OAuth 授权' : '连接'}</Button></div></div>
    </form>
  </Modal>;
}
