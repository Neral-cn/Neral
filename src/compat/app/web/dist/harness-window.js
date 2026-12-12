(() => {
  if (!document.querySelector('meta[name="neral-network-check"]') || location.pathname !== '/') return;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '连接 Harness 团队 ↗';
  button.style.cssText = 'padding:8px 14px;border-radius:9px;background:#24584b;color:white;border:0;cursor:pointer;font:inherit;font-size:14px;margin:6px 0';
  button.onclick = async () => {
    button.disabled = true;
    try {
      const response = await fetch('/api/v1/host/harness-window', {
        method: 'POST', headers: { 'X-Neral-Window': 'harness' }
      });
      if (response.status !== 204) throw Error();
    } catch {
      alert('无法启动团队窗口，请从 Neral.exe 同目录打开 Neral-Harness.exe。');
    } finally { button.disabled = false; }
  };
  function mount() {
    const heading = document.querySelector('.work .heading');
    if (!heading || !['', '#/', '#/projects'].includes(location.hash)) {
      if (button.isConnected) button.remove();
    } else if (!button.isConnected) heading.after(button);
  }
  new MutationObserver(mount).observe(document.getElementById('root'), { childList:true, subtree:true });
  window.addEventListener('hashchange', mount);
  mount();
})();
