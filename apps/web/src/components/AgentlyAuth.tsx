import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { AgentlyProgress } from '@mail/shared';
import { api, json } from '../api';
import { Button } from './ui';

type Props = {
  session: AgentlyProgress;
  onSaved: (id: string) => void;
  onCancel: () => void;
  onBusy: (busy: boolean) => void;
};

export function AgentlyAuthorization({ session, onSaved, onCancel, onBusy }: Props) {
  const [selectedAliasId, setSelectedAliasId] = useState<string>();
  const progress = useQuery({
    queryKey: ['agently-session', session.id],
    queryFn: () => api<AgentlyProgress>(`/agently/sessions/${session.id}`),
    initialData: session,
    retry: false,
    refetchInterval: query => ['waiting', 'saving'].includes(query.state.data?.status ?? '') && !query.state.error ? 2000 : false,
  });

  const finish = useMutation({
    mutationFn: (aliasId?: string) => api<AgentlyProgress>(`/agently/sessions/${session.id}/complete`, json('POST', aliasId ? { aliasId } : {})),
    onSuccess: result => { if (result.accountId) onSaved(result.accountId); },
  });

  const status = progress.data.status;
  const aliases = progress.data.aliases ?? [];
  const multipleAliases = aliases.length > 1;
  const completed = useRef(false);
  const { mutate: complete } = finish;

  useEffect(() => { onBusy(finish.isPending); }, [finish.isPending, onBusy]);

  useEffect(() => {
    if (aliases.length && !selectedAliasId) {
      setSelectedAliasId((aliases.find(item => item.isPrimary) ?? aliases[0]).aliasId);
    }
  }, [aliases, selectedAliasId]);

  // If the account only has one alias, finish connecting automatically as soon as browser authorization succeeds.
  useEffect(() => {
    if (status === 'ready' && !multipleAliases && !completed.current) {
      completed.current = true;
      complete(aliases[0]?.aliasId);
    }
  }, [status, multipleAliases, aliases, complete]);

  return <div className="oauth-authorization">
    <p role="status">
      {status === 'ready' && multipleAliases
        ? '已取得 QQ Agent 邮箱授权，请选择要接入的邮箱别名：'
        : status === 'ready' || status === 'saving'
          ? finish.error ? '已取得 QQ Agent 邮箱授权，但保存未完成。' : '已取得授权，正在保存并连接…'
          : status === 'error'
            ? '本次授权未完成。'
            : '请在浏览器打开 agent.qq.com 完成授权，然后返回此处等待自动连接。'}
    </p>

    {status === 'waiting' && <>
      <a className="button button-primary" href={session.authorizationUrl} target="_blank" rel="noreferrer">
        打开 QQ Agent 授权页 ↗
      </a>
      {session.inputCode && (
        <p className="hint">如页面要求输入设备码，请填写：<strong>{session.inputCode}</strong></p>
      )}
    </>}

    {status === 'ready' && multipleAliases && (
      <div className="form-fields">
        <label>
          选择邮箱别名
          <select value={selectedAliasId ?? ''} onChange={event => setSelectedAliasId(event.target.value)}>
            {aliases.map(item => (
              <option key={item.aliasId} value={item.aliasId}>
                {item.name} &lt;{item.email}&gt;{item.isPrimary ? '（主别名）' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>
    )}

    {(progress.error || progress.data.error || finish.error) && (
      <p className="error" role="alert">{progress.error?.message || progress.data.error || finish.error?.message}</p>
    )}
    <p className="hint">本次授权有效至 {new Date(session.expiresAt).toLocaleTimeString()}。令牌加密保存在本机，不会显示在网页中。</p>
    <div className="form-footer">
      <Button type="button" onClick={onCancel} disabled={finish.isPending}>返回设置</Button>
      <Button
        type="button"
        variant="primary"
        disabled={status !== 'ready' || finish.isPending}
        onClick={() => finish.mutate(selectedAliasId)}
      >
        {finish.isPending ? '正在保存…' : finish.error ? '重试保存' : '完成连接'}
      </Button>
    </div>
  </div>;
}
