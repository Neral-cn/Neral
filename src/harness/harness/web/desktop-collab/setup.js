(function () {
  'use strict';

  const api = window.neralSetup;
  const form = document.getElementById('setup-form');
  const usernameInput = document.getElementById('username');
  const passwordInput = document.getElementById('password');
  const confirmInput = document.getElementById('confirm');
  const submitButton = document.getElementById('submit');
  const errorBox = document.getElementById('error');
  const successBox = document.getElementById('success');
  const successUser = document.getElementById('success-user');
  const dataDir = document.getElementById('data-dir');
  let busy = false;
  let done = false;

  function showError(message) {
    if (!message) {
      errorBox.hidden = true;
      errorBox.textContent = '';
      return;
    }
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  function markInvalid(input, invalid) {
    if (invalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function validate() {
    const username = usernameInput.value.normalize('NFKC').trim();
    const password = passwordInput.value;
    const confirm = confirmInput.value;
    markInvalid(usernameInput, false);
    markInvalid(passwordInput, false);
    markInvalid(confirmInput, false);
    if ([...username].length < 2 || [...username].length > 32) {
      markInvalid(usernameInput, true);
      return '用户名需要 2–32 个字符。';
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(username)) {
      markInvalid(usernameInput, true);
      return '用户名只能包含文字、数字、点、下划线和短横线，且需以文字或数字开头。';
    }
    if (new TextEncoder().encode(password).length < 10) {
      markInvalid(passwordInput, true);
      return '密码至少需要 10 个字符。';
    }
    if (password !== confirm) {
      markInvalid(confirmInput, true);
      return '两次输入的密码不一致。';
    }
    return '';
  }

  async function loadContext() {
    if (!api) {
      showError('初始化通道不可用，请重新启动应用。');
      submitButton.disabled = true;
      return;
    }
    try {
      const context = await api.context();
      if (context && context.dataDir) dataDir.textContent = context.dataDir;
      if (context && context.version) document.title = `初始化 Neral 协作 ${context.version}`;
    } catch (error) {
      dataDir.textContent = '读取失败';
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || done) return;
    showError('');
    const message = validate();
    if (message) {
      showError(message);
      return;
    }
    busy = true;
    submitButton.disabled = true;
    submitButton.textContent = '正在创建管理员…';
    try {
      const result = await api.submit({
        username: usernameInput.value.normalize('NFKC').trim(),
        password: passwordInput.value,
        confirm: confirmInput.value,
      });
      if (!result || !result.ok) {
        showError((result && result.error) || '初始化失败，请重试。');
        return;
      }
      done = true;
      form.hidden = true;
      successUser.textContent = result.username || usernameInput.value.normalize('NFKC').trim();
      successBox.hidden = false;
    } catch (error) {
      showError(error && error.message ? error.message : '初始化失败，请重试。');
    } finally {
      busy = false;
      if (!done) {
        submitButton.disabled = false;
        submitButton.textContent = '创建管理员并打开工作台';
      }
    }
  });

  [usernameInput, passwordInput, confirmInput].forEach((input) => {
    input.addEventListener('input', () => {
      markInvalid(input, false);
      showError('');
    });
  });

  loadContext().finally(() => {
    // 供本机自动化测试等待页面脚本与 IPC 就绪；不暴露任何敏感信息。
    document.documentElement.dataset.setupReady = '1';
  });
})();
