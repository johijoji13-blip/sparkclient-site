(() => {
  const $ = (id) => document.getElementById(id);
  const authView = $("authView");
  const cabinetView = $("cabinetView");
  const authMsg = $("authMsg");
  const orderMsg = $("orderMsg");
  const ordersList = $("ordersList");

  const STATUS_LABELS = {
    pending: "Ожидает проверки",
    issued: "Ключ выдан",
    rejected: "Отклонён"
  };

  async function api(path, options = {}) {
    const init = { method: options.method || "GET", credentials: "same-origin", headers: {} };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Ошибка запроса");
    return data;
  }

  function showMsg(node, text, isError = true) {
    node.textContent = text || "";
    node.classList.toggle("is-error", !!text && isError);
    node.classList.toggle("is-ok", !!text && !isError);
  }

  function formatDate(sec) {
    if (!sec) return "—";
    return new Date(sec * 1000).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = "Скопировано";
      setTimeout(() => { btn.textContent = old; }, 1500);
    } catch {
      window.prompt("Скопируй ключ вручную:", text);
    }
  }

  function renderOrder(order) {
    const card = el("article", `order-card order-card--${order.status}`);

    const head = el("div", "order-card__head");
    head.append(el("b", "", `Заказ #${order.funpay_order}`));
    head.append(el("span", `badge badge--${order.status}`, STATUS_LABELS[order.status] || order.status));
    card.append(head);

    const meta = el("div", "order-meta");
    meta.append(el("span", "", `HWID: ${order.hwid}`));
    meta.append(el("span", "", `Срок: ${order.term_label}`));
    meta.append(el("span", "", `Создан: ${formatDate(order.created_at)}`));
    card.append(meta);

    if (order.status === "issued" && order.license) {
      const box = el("div", "license-box");
      const label = el("div", "license-box__label", "Ключ активации");
      const row = el("div", "license-box__row");
      const input = el("textarea", "license-input");
      input.readOnly = true;
      input.rows = 2;
      input.spellcheck = false;
      input.value = order.license;
      const copy = el("button", "btn btn--primary btn--sm", "Копировать");
      copy.type = "button";
      copy.addEventListener("click", () => copyText(order.license, copy));
      row.append(input, copy);
      box.append(label, row);
      if (order.expires_at) {
        box.append(el("div", "license-box__hint", `Действует до: ${formatDate(order.expires_at)}`));
      } else {
        box.append(el("div", "license-box__hint", "Бессрочный ключ"));
      }
      box.append(el("div", "license-box__hint", "Вставь ключ в окно «Активация SparkClient» и нажми «Активировать»."));
      card.append(box);
    }

    if (order.status === "rejected") {
      const reason = order.note ? `Причина: ${order.note}` : "Заявка отклонена. Проверь номер заказа и HWID или напиши продавцу в FunPay.";
      card.append(el("p", "order-reason", reason));
    }

    if (order.status === "pending") {
      const actions = el("div", "order-actions");
      const cancel = el("button", "btn btn--ghost btn--sm", "Отменить заявку");
      cancel.type = "button";
      cancel.addEventListener("click", async () => {
        if (!confirm("Отменить заявку?")) return;
        cancel.disabled = true;
        try {
          await api(`/api/orders/${order.id}`, { method: "DELETE" });
          await loadOrders();
        } catch (err) {
          showMsg(orderMsg, err.message);
          cancel.disabled = false;
        }
      });
      actions.append(cancel);
      card.append(actions);
    }

    return card;
  }

  async function loadOrders() {
    try {
      const data = await api("/api/orders");
      ordersList.textContent = "";
      if (!data.orders.length) {
        ordersList.append(el("p", "muted", "Заявок пока нет. Оплати клиент на FunPay и заполни форму слева."));
        return;
      }
      for (const order of data.orders) ordersList.append(renderOrder(order));
    } catch (err) {
      if (/войти/i.test(err.message)) {
        showAuth();
        return;
      }
      ordersList.textContent = "";
      ordersList.append(el("p", "order-reason", err.message));
    }
  }

  function showAuth() {
    authView.hidden = false;
    cabinetView.hidden = true;
  }

  async function showCabinet(user) {
    $("userName").textContent = user.username;
    authView.hidden = true;
    cabinetView.hidden = false;
    showMsg(orderMsg, "");
    ordersList.textContent = "";
    ordersList.append(el("p", "muted", "Загрузка..."));
    await loadOrders();
  }

  async function init() {
    try {
      const data = await api("/api/me");
      if (data.user) {
        await showCabinet(data.user);
      } else {
        showAuth();
      }
    } catch (err) {
      showAuth();
      showMsg(authMsg, err.message);
    }
  }

  document.querySelectorAll(".auth-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".auth-tab").forEach((t) => t.classList.toggle("is-active", t === tab));
      const isLogin = tab.dataset.tab === "login";
      $("loginForm").hidden = !isLogin;
      $("registerForm").hidden = isLogin;
      showMsg(authMsg, "");
    });
  });

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(authMsg, "");
    const form = e.currentTarget;
    const username = form.username.value.trim();
    const password = form.password.value;
    if (!username || !password) {
      showMsg(authMsg, "Введи логин и пароль");
      return;
    }
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const data = await api("/api/login", { method: "POST", body: { username, password } });
      form.reset();
      await showCabinet(data.user);
    } catch (err) {
      showMsg(authMsg, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("registerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(authMsg, "");
    const form = e.currentTarget;
    const username = form.username.value.trim();
    const password = form.password.value;
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) {
      showMsg(authMsg, "Логин: 3–24 символа, латиница, цифры и _");
      return;
    }
    if (password.length < 6) {
      showMsg(authMsg, "Пароль минимум 6 символов");
      return;
    }
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const data = await api("/api/register", { method: "POST", body: { username, password } });
      form.reset();
      await showCabinet(data.user);
    } catch (err) {
      showMsg(authMsg, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  const hwidInput = document.querySelector('#orderForm input[name="hwid"]');
  hwidInput.addEventListener("input", () => {
    let value = hwidInput.value.toUpperCase().replace(/[^0-9A-F]/g, "");
    if (value.length > 12) value = value.slice(0, 12);
    const parts = value.match(/.{1,4}/g) || [];
    hwidInput.value = parts.join("-");
  });

  $("orderForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(orderMsg, "");
    const form = e.currentTarget;
    const funpay_order = form.funpay_order.value.trim();
    const hwid = form.hwid.value.trim().toUpperCase();
    const term = form.term.value;
    if (!funpay_order) {
      showMsg(orderMsg, "Укажи номер заказа FunPay");
      return;
    }
    if (!/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(hwid)) {
      showMsg(orderMsg, "HWID должен быть вида XXXX-XXXX-XXXX");
      return;
    }
    const btn = $("orderSubmit");
    btn.disabled = true;
    try {
      await api("/api/orders", { method: "POST", body: { funpay_order, hwid, term } });
      form.funpay_order.value = "";
      showMsg(orderMsg, "Заявка отправлена. Ожидай проверки — ключ появится справа.", false);
      await loadOrders();
    } catch (err) {
      showMsg(orderMsg, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("logoutBtn").addEventListener("click", async () => {
    try {
      await api("/api/logout", { method: "POST" });
    } catch {}
    showAuth();
    showMsg(authMsg, "");
  });

  init();
})();
