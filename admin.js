(() => {
  const $ = (id) => document.getElementById(id);
  const loginView = $("adminLoginView");
  const adminView = $("adminView");
  const ordersBox = $("adminOrders");
  const loginMsg = $("adminLoginMsg");
  const adminMsg = $("adminMsg");

  const TERMS = {
    "7d": "7 дней",
    "30d": "30 дней",
    "forever": "навсегда"
  };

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

  function renderOrder(order) {
    const card = el("article", `order-card order-card--${order.status}`);

    const head = el("div", "order-card__head");
    head.append(el("b", "", `#${order.id} · ${order.username} · FunPay ${order.funpay_order}`));
    head.append(el("span", `badge badge--${order.status}`, STATUS_LABELS[order.status] || order.status));
    card.append(head);

    const meta = el("div", "order-meta");
    meta.append(el("span", "", `HWID: ${order.hwid}`));
    meta.append(el("span", "", `Срок: ${order.term_label}`));
    meta.append(el("span", "", `Создан: ${formatDate(order.created_at)}`));
    if (order.processed_at) meta.append(el("span", "", `Обработан: ${formatDate(order.processed_at)}`));
    card.append(meta);

    if (order.license) {
      const box = el("div", "license-box");
      box.append(el("div", "license-box__label", "Выданный ключ"));
      const input = el("textarea", "license-input");
      input.readOnly = true;
      input.rows = 2;
      input.spellcheck = false;
      input.value = order.license;
      box.append(input);
      if (order.expires_at) {
        box.append(el("div", "license-box__hint", `Действует до: ${formatDate(order.expires_at)}`));
      } else {
        box.append(el("div", "license-box__hint", "Бессрочный ключ"));
      }
      card.append(box);
    }

    if (order.note) card.append(el("p", "order-reason", `Комментарий: ${order.note}`));

    if (order.status !== "issued") {
      const actions = el("div", "order-actions admin-actions");
      const select = el("select", "term-select");
      for (const [value, label] of Object.entries(TERMS)) {
        const option = el("option", "", label);
        option.value = value;
        if (value === order.term) option.selected = true;
        select.append(option);
      }
      const issue = el("button", "btn btn--primary btn--sm", "Выдать ключ");
      issue.type = "button";
      issue.addEventListener("click", async () => {
        issue.disabled = true;
        showMsg(adminMsg, "");
        try {
          await api(`/api/admin/orders/${order.id}/issue`, {
            method: "POST",
            body: { term: select.value }
          });
          showMsg(adminMsg, `Ключ по заказу #${order.id} выдан`, false);
          await loadOrders();
        } catch (err) {
          showMsg(adminMsg, err.message);
          issue.disabled = false;
        }
      });

      const reject = el("button", "btn btn--ghost btn--sm", "Отклонить");
      reject.type = "button";
      reject.addEventListener("click", async () => {
        const note = prompt("Причина отклонения (необязательно):");
        if (note === null) return;
        reject.disabled = true;
        showMsg(adminMsg, "");
        try {
          await api(`/api/admin/orders/${order.id}/reject`, {
            method: "POST",
            body: { note }
          });
          showMsg(adminMsg, `Заказ #${order.id} отклонён`, false);
          await loadOrders();
        } catch (err) {
          showMsg(adminMsg, err.message);
          reject.disabled = false;
        }
      });

      actions.append(select, issue, reject);
      card.append(actions);
    }

    return card;
  }

  async function loadOrders() {
    try {
      const data = await api("/api/admin/orders");
      ordersBox.textContent = "";
      const pending = data.orders.filter((o) => o.status === "pending").length;
      $("adminSummary").textContent = data.orders.length
        ? `Всего заказов: ${data.orders.length} · ожидают проверки: ${pending}`
        : "Заказов пока нет";
      if (!data.orders.length) {
        ordersBox.append(el("p", "muted", "Когда покупатель отправит заявку, она появится здесь."));
        return;
      }
      for (const order of data.orders) ordersBox.append(renderOrder(order));
    } catch (err) {
      if (/администратора/i.test(err.message)) {
        showLogin();
        return;
      }
      showMsg(adminMsg, err.message);
    }
  }

  function showLogin() {
    loginView.hidden = false;
    adminView.hidden = true;
    $("adminLogoutBtn").hidden = true;
  }

  async function showAdmin() {
    loginView.hidden = true;
    adminView.hidden = false;
    $("adminLogoutBtn").hidden = false;
    showMsg(adminMsg, "");
    ordersBox.textContent = "";
    ordersBox.append(el("p", "muted", "Загрузка..."));
    await loadOrders();
  }

  async function init() {
    try {
      const data = await api("/api/admin/me");
      if (data.admin) await showAdmin();
      else showLogin();
    } catch (err) {
      showLogin();
      showMsg(loginMsg, err.message);
    }
  }

  $("adminLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(loginMsg, "");
    const form = e.currentTarget;
    const password = form.password.value;
    if (!password) {
      showMsg(loginMsg, "Введи пароль");
      return;
    }
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await api("/api/admin/login", { method: "POST", body: { password } });
      form.reset();
      await showAdmin();
    } catch (err) {
      showMsg(loginMsg, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("adminLogoutBtn").addEventListener("click", async () => {
    try {
      await api("/api/admin/logout", { method: "POST" });
    } catch {}
    showLogin();
    showMsg(loginMsg, "");
  });

  $("refreshBtn").addEventListener("click", async () => {
    showMsg(adminMsg, "");
    await loadOrders();
  });

  init();
})();
