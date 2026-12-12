import { tr } from '../lib/language';
import { useState } from 'react';
import { api, isSelfHosted } from '../api/client';
import type { Membership } from '../api/types';
import { GlobalPage, useSubmit } from '../components/Mast';
import { Button, Field, FormError, FormFoot, useToast } from '../components/ui';
import { navigate, useRoute } from '../router';
import { useSession } from '../state/session';

// 兑换一次性入组链接：#/join?token=…，也可以手动粘贴链接或令牌。
// 正式自托管模式下，未登录访客在同一页面设置用户名和密码完成注册并加入项目。
export function JoinPage() {
  const route = useRoute();
  const { profile, registerWithInvite } = useSession();
  const [input, setInput] = useState(route.query.get('token') ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const toast = useToast();
  const redeem = useSubmit();
  const register = useSubmit();

  const tokenOf = (value: string) => {
    const match = /[?&]token=([^&]+)/.exec(value);
    return decodeURIComponent(match ? match[1] : value.trim());
  };

  const submit = () =>
    redeem.run(async () => {
      const membership = await api<Membership>('POST', '/invites/redeem', { body: { invite_token: tokenOf(input) } });
      toast('已加入项目');
      navigate(`/p/${membership.project_id}`);
    });

  const registerAndJoin = () =>
    register.run(async () => {
      if (password !== confirm) throw new Error('两次输入的密码不一致');
      const result = await registerWithInvite(username, password, tokenOf(input));
      toast('账号已创建，已加入项目');
      navigate(`/p/${result.project_id}`);
    });

  if (isSelfHosted && !profile) {
    return (
      <GlobalPage title="接受邀请" intro="邀请只能使用一次。设置用户名和密码后直接加入项目。">
        <form
          className="contenttake"
          onSubmit={(event) => {
            event.preventDefault();
            registerAndJoin();
          }}
        >
          <Field label="邀请链接或令牌">
            <textarea className="field" rows={3} required value={input} onChange={(event) => setInput(event.target.value)} placeholder="粘贴管理员发来的链接" />
          </Field>
          <div className="two">
            <Field label={tr("用户名", "Username")} hint="2–32 个字符，不能与已有账号重名。">
              <input name="username" required maxLength={32} value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" />
            </Field>
            <Field label={tr("密码", "Password")} hint="至少 10 个字符。">
              <input name="password" type="password" required minLength={10} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />
            </Field>
          </div>
          <Field label="确认密码">
            <input name="confirm" type="password" required minLength={10} maxLength={256} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" />
          </Field>
          <FormError>{register.error}</FormError>
          <FormFoot>
            <Button type="submit" variant="solid" disabled={register.busy || !input.trim() || !username.trim() || !password}>
              {register.busy ? '正在创建账号…' : '创建账号并加入'}
            </Button>
          </FormFoot>
        </form>
      </GlobalPage>
    );
  }

  return (
    <GlobalPage title={tr("加入项目", "Join project")} intro="邀请链接只能使用一次，兑换后直接进入项目。">
      <form
        className="contenttake"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label="邀请链接或令牌">
          <textarea className="field" rows={3} required value={input} onChange={(event) => setInput(event.target.value)} placeholder="粘贴管理员发来的链接" />
        </Field>
        <FormError>{redeem.error}</FormError>
        <FormFoot>
          <Button type="submit" variant="solid" disabled={redeem.busy || !input.trim()}>兑换并加入</Button>
        </FormFoot>
      </form>
    </GlobalPage>
  );
}
