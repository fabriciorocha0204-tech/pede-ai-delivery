import { neon } from '@neondatabase/serverless';
import { randomBytes } from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const E = (m, s = 400) => J({ error: m }, s);
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const UU = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = ['recebido', 'preparo', 'entrega', 'entregue', 'cancelado'];
const slugify = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
const money = n => Math.round(n * 100) / 100;

async function menu(shopId, all) {
  const [cats, items, addons] = await Promise.all([
    sql`select id,name from categories where shop_id=${shopId}::uuid order by position`,
    sql`select id,category_id,name,description,price,allow_addons,is_active from items where shop_id=${shopId}::uuid and (${all} or is_active) order by position`,
    sql`select id,name,price from addons where shop_id=${shopId}::uuid order by position`
  ]);
  return {
    categories: cats.map(c => ({ id: c.id, name: c.name, items: items.filter(i => i.category_id === c.id).map(i => ({ id: i.id, name: i.name, description: i.description, price: +i.price, allow_addons: i.allow_addons, is_active: i.is_active })) })),
    addons: addons.map(a => ({ id: a.id, name: a.name, price: +a.price }))
  };
}

async function saveShop(id, m) {
  const cats = (m.categories || []).slice(0, 30).map(c => ({
    name: str(c.name, 60) || 'Categoria',
    items: (c.items || []).slice(0, 200).map(i => ({ name: str(i.name, 80), description: str(i.description, 200), price: Math.max(0, +i.price || 0), allow_addons: !!i.allow_addons, is_active: i.is_active !== false })).filter(i => i.name)
  }));
  const ads = (m.addons || []).slice(0, 60).map(a => ({ name: str(a.name, 60), price: Math.max(0, +a.price || 0) })).filter(a => a.name);
  await sql.transaction([
    sql`update shops set name=${str(m.name, 80) || 'Lanchonete'}, tagline=${str(m.tagline, 120)}, notice=${str(m.notice, 300)}, phone=${str(m.phone, 30)}, fee=${Math.max(0, +m.fee || 0)}, is_open=${m.is_open !== false} where id=${id}::uuid`,
    sql`delete from categories where shop_id=${id}::uuid`,
    sql`delete from addons where shop_id=${id}::uuid`,
    sql`insert into addons(shop_id,name,price,position) select ${id}::uuid, a->>'name', (a->>'price')::numeric, ord from jsonb_array_elements(${JSON.stringify(ads)}::jsonb) with ordinality as t(a,ord)`,
    sql`with cats as (select c, ord from jsonb_array_elements(${JSON.stringify(cats)}::jsonb) with ordinality as t(c,ord)),
      ins as (insert into categories(shop_id,name,position) select ${id}::uuid, c->>'name', ord from cats returning id, position)
      insert into items(shop_id,category_id,name,description,price,allow_addons,is_active,position)
      select ${id}::uuid, ins.id, it->>'name', it->>'description', (it->>'price')::numeric, (it->>'allow_addons')::boolean, (it->>'is_active')::boolean, io.ord
      from ins join cats on cats.ord = ins.position, jsonb_array_elements(cats.c->'items') with ordinality as io(it,ord)`
  ]);
}

async function who(req) {
  const t = (req.headers.get('authorization') || '').replace('Bearer ', '');
  if (!t) return null;
  const r = await sql`select s.id,s.email,s.role,s.shop_id from sessions x join staff s on s.id=x.staff_id where x.token=${t} and x.expires_at>now()`;
  return r[0] || null;
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?\/api\//, '').replace(/\/$/, '');
    const M = req.method;
    const b = ['POST', 'PUT', 'PATCH'].includes(M) ? await req.json().catch(() => ({})) : {};

    // ---------- público ----------
    if (M === 'GET' && path === 'shops')
      return J(await sql`select slug,name,tagline,is_open from shops where is_active and not is_template order by name`);

    if (M === 'GET' && path.startsWith('shop/')) {
      const s = (await sql`select id,slug,name,tagline,notice,fee,is_open from shops where slug=${path.slice(5)} and is_active`)[0];
      if (!s) return E('Lanchonete não encontrada', 404);
      const { id, ...pub } = s;
      return J({ ...pub, fee: +s.fee, ...(await menu(id, false)) });
    }

    if (M === 'POST' && path === 'orders') {
      const sh = (await sql`select id,fee,is_open,is_active from shops where slug=${str(b.slug, 60)}`)[0];
      if (!sh || !sh.is_active) return E('Lanchonete indisponível', 404);
      if (!sh.is_open) return E('A lanchonete está fechada no momento', 409);
      const c = b.customer || {};
      const name = str(c.name, 80), addr = str(c.address, 200), pay = str(c.payment, 40);
      if (!name || !addr || !pay) return E('Preencha nome, endereço e pagamento');
      const raw = (b.items || []).slice(0, 40);
      if (!raw.length) return E('Carrinho vazio');
      const ids = [...new Set(raw.map(i => String(i.id)))].filter(x => UU.test(x));
      const aids = [...new Set(raw.flatMap(i => (i.addons || []).map(String)))].filter(x => UU.test(x));
      const [its, ads] = await Promise.all([
        sql`select id,name,price from items where shop_id=${sh.id}::uuid and is_active and id=any(${ids}::uuid[])`,
        sql`select id,name,price from addons where shop_id=${sh.id}::uuid and id=any(${aids}::uuid[])`
      ]);
      const lines = [];
      for (const r of raw) {
        const it = its.find(x => x.id === r.id);
        if (!it) return E('Um dos itens não está mais disponível');
        const ex = (r.addons || []).map(a => ads.find(x => x.id === a)).filter(Boolean);
        const qty = Math.min(50, Math.max(1, parseInt(r.qty) || 1));
        lines.push({ name: it.name, qty, unit_price: money(+it.price + ex.reduce((s, e) => s + +e.price, 0)), addons: ex.map(e => e.name).join(', '), notes: str(r.notes, 150) });
      }
      const subtotal = money(lines.reduce((s, l) => s + l.unit_price * l.qty, 0)), fee = +sh.fee, total = money(subtotal + fee);
      const code = randomBytes(5).toString('hex');
      await sql`with o as (insert into orders(code,shop_id,customer_name,customer_phone,address,payment,change_for,subtotal,fee,total)
        values(${code},${sh.id}::uuid,${name},${str(c.phone, 30)},${addr},${pay},${str(c.change, 30)},${subtotal},${fee},${total}) returning id)
        insert into order_items(order_id,name,qty,unit_price,addons,notes)
        select o.id,x.name,x.qty,x.unit_price,x.addons,x.notes from o, jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) as x(name text,qty int,unit_price numeric,addons text,notes text)`;
      return J({ code });
    }

    if (M === 'GET' && path.startsWith('order/')) {
      const o = (await sql`select o.id,o.code,o.customer_name,o.address,o.payment,o.subtotal,o.fee,o.total,o.status,o.created_at,s.name shop,s.slug from orders o join shops s on s.id=o.shop_id where o.code=${path.slice(6)}`)[0];
      if (!o) return E('Pedido não encontrado', 404);
      const items = await sql`select name,qty,unit_price,addons,notes from order_items where order_id=${o.id}::uuid`;
      const { id, ...rest } = o;
      return J({ ...rest, items });
    }

    if (M === 'POST' && path === 'login') {
      const email = str(b.email, 120).toLowerCase();
      const r = (await sql`select id,role from staff where email=${email} and password_hash=crypt(${String(b.password ?? '')},password_hash)`)[0];
      if (!r) return E('E-mail ou senha incorretos', 401);
      const token = randomBytes(24).toString('hex');
      await sql`insert into sessions(token,staff_id,expires_at) values(${token},${r.id}::uuid,now()+interval '14 days')`;
      return J({ token, role: r.role });
    }

    // ---------- autenticado ----------
    const u = await who(req);
    if (!u) return E('Faça login', 401);

    if (M === 'GET' && path === 'me') return J({ email: u.email, role: u.role });
    if (M === 'POST' && path === 'logout') {
      await sql`delete from sessions where token=${(req.headers.get('authorization') || '').replace('Bearer ', '')}`;
      return J({ ok: 1 });
    }
    if (M === 'POST' && path === 'password') {
      const np = String(b.new ?? '');
      if (np.length < 6) return E('A nova senha precisa ter ao menos 6 caracteres');
      const ok = await sql`update staff set password_hash=crypt(${np},gen_salt('bf')) where id=${u.id}::uuid and password_hash=crypt(${String(b.old ?? '')},password_hash) returning id`;
      return ok.length ? J({ ok: 1 }) : E('Senha atual incorreta', 403);
    }

    if (path.startsWith('manage/')) {
      let sid = u.shop_id;
      if (u.role === 'admin') {
        const r = (await sql`select id from shops where slug=${url.searchParams.get('loja') || ''}`)[0];
        sid = r?.id;
      }
      if (!sid) return E('Lanchonete não definida', 400);
      const what = path.slice(7);
      if (M === 'GET' && what === 'shop') {
        const s = (await sql`select slug,name,tagline,notice,phone,fee,is_open from shops where id=${sid}::uuid`)[0];
        return J({ ...s, fee: +s.fee, ...(await menu(sid, true)) });
      }
      if (M === 'PUT' && what === 'shop') { await saveShop(sid, b); return J({ ok: 1 }); }
      if (M === 'GET' && what === 'orders') {
        const os = await sql`select o.id,o.code,o.customer_name,o.customer_phone,o.address,o.payment,o.change_for,o.subtotal,o.fee,o.total,o.status,o.created_at,
          coalesce((select json_agg(json_build_object('name',name,'qty',qty,'unit_price',unit_price,'addons',addons,'notes',notes)) from order_items where order_id=o.id),'[]'::json) items
          from orders o where o.shop_id=${sid}::uuid order by o.created_at desc limit 100`;
        return J(os);
      }
      if (M === 'PATCH' && what === 'orders') {
        if (!STATUS.includes(b.status) || !UU.test(String(b.id))) return E('Dados inválidos');
        await sql`update orders set status=${b.status}, updated_at=now() where id=${b.id}::uuid and shop_id=${sid}::uuid`;
        return J({ ok: 1 });
      }
    }

    if (path.startsWith('admin/')) {
      if (u.role !== 'admin') return E('Acesso restrito', 403);
      const what = path.slice(6);
      if (M === 'GET' && what === 'shops')
        return J(await sql`select s.id,s.slug,s.name,s.is_active,s.is_template,(select string_agg(email,', ') from staff where shop_id=s.id) owners,(select count(*)::int from orders where shop_id=s.id) orders from shops s order by s.created_at`);
      if (M === 'POST' && what === 'toggle') {
        await sql`update shops set is_active=not is_active where id=${String(b.id)}::uuid`;
        return J({ ok: 1 });
      }
      if (M === 'POST' && what === 'staff') {
        const email = str(b.email, 120).toLowerCase(), pw = String(b.password ?? '');
        const s = (await sql`select id from shops where slug=${str(b.slug, 60)}`)[0];
        if (!s || !email.includes('@') || pw.length < 6) return E('Informe e-mail válido e senha com 6+ caracteres');
        await sql`insert into staff(email,password_hash,role,shop_id) values(${email},crypt(${pw},gen_salt('bf')),'owner',${s.id}::uuid)
          on conflict(email) do update set password_hash=crypt(${pw},gen_salt('bf')), shop_id=${s.id}::uuid where staff.role='owner'`;
        return J({ ok: 1 });
      }
      if (M === 'POST' && what === 'shops') {
        const name = str(b.name, 80), slug = slugify(b.slug || name);
        if (!name || !slug) return E('Informe o nome da lanchonete');
        const tpl = (await sql`select id,fee from shops where slug='modelo'`)[0];
        const m = await menu(tpl.id, true);
        let id;
        try { id = (await sql`insert into shops(slug,name,fee) values(${slug},${name},${tpl.fee}) returning id`)[0].id; }
        catch (e) { return E('Esse link já está em uso', 409); }
        await saveShop(id, { name, fee: +tpl.fee, is_open: true, ...m });
        const email = str(b.email, 120).toLowerCase(), pw = String(b.password ?? '');
        if (email.includes('@') && pw.length >= 6)
          await sql`insert into staff(email,password_hash,role,shop_id) values(${email},crypt(${pw},gen_salt('bf')),'owner',${id}::uuid) on conflict(email) do nothing`;
        return J({ slug });
      }
    }
    return E('Rota não encontrada', 404);
  } catch (e) {
    console.error(e);
    return E('Erro interno', 500);
  }
};
