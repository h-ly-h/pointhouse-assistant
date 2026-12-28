(async () => {
  const t = localStorage.getItem('AUTH_TOKEN') || '';
  const auth = /^Bearer /i.test(t) ? t : ('Bearer ' + t);
  const me = await (await fetch('/api/users/me', { headers: { Authorization: auth } })).json();
  return JSON.stringify({ id: me.id, name: me.name, username: me.username, studentId: me.studentId });
})()
