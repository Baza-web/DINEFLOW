import { useState } from 'react';
import { ChefHat, Clock } from 'lucide-react';
import { api, can, post } from '../lib/api';
import { orderType, words } from '../lib/format';
import { useLoad, useNow, useOutlets } from '../lib/hooks';
import type { Ticket } from '../lib/types';
import { Details } from '../ui/dish';
import { Badge, Empty, Loading, Notice, Page, Segmented, useAct } from '../ui/ui';

export function Kitchen() {
  const { outletId, outlets, nameOf } = useOutlets();
  const { data, error, reload } = useLoad(() => api<Ticket[]>('GET', '/kds/tickets'), [], 4000);
  const [station, setStation] = useState('');
  const now = useNow(15_000);
  const { busy, act } = useAct();
  if (!data) return <Page title="Kitchen"><Loading error={error} retry={reload} /></Page>;

  const here = data.filter(t => !outletId || t.outletId === outletId);
  const stations = [...new Set([...here.map(t => t.station), ...(station ? [station] : [])])].sort();
  const tickets = here.filter(t => !station || t.station === station);
  const move = (t: Ticket) => act(async () => { try { await post(`/kds/tickets/${t.id}/status`, { status: t.status === 'new' ? 'preparing' : 'ready' }); } finally { await reload(); } });

  return (
    <Page title="Kitchen" sub={`${tickets.filter(t => t.status === 'new').length} waiting, ${tickets.filter(t => t.status === 'preparing').length} cooking`}
      actions={stations.length > 1 && <Segmented label="Station" value={station} onChange={setStation} options={[['', 'All'], ...stations.map(s => [s, words(s)] as [string, string])]} />}>
      {error && <Notice>{error} Showing the last orders received.</Notice>}
      {tickets.length === 0 ? <Empty icon={ChefHat} title="Nothing to cook">New orders appear here by themselves.</Empty> : (
        <div className="tickets">
          {tickets.map(t => {
            const min = Math.max(0, Math.floor((now - t.createdAt) / 60_000));
            return (
              <article key={t.id} className={`ticket ${t.status} ${min >= 20 ? 'late' : min >= 10 ? 'warm' : ''}`}>
                <header>
                  <h2>#{t.orderNumber}</h2>
                  <Badge tone={min >= 20 ? 'bad' : min >= 10 ? 'warn' : 'neutral'}><Clock aria-hidden /> {min} min{min >= 20 && ', late'}</Badge>
                </header>
                <p className="muted">{t.tableLabel ? `Table ${t.tableLabel}` : orderType(t.orderType)}{t.guestName && ` for ${t.guestName}`} · {words(t.station)}{!outletId && outlets.length > 1 && ` · ${nameOf(t.outletId)}`}</p>
                <ul>{t.lines.map(l => <li key={l.id}><b>{l.qty}</b><div>{l.name}{l.comboName && <small className="muted">part of {l.comboName}</small>}<Details choices={l.choices} note={l.note} each /></div></li>)}</ul>
                {t.note && <Notice tone="info">{t.note}</Notice>}
                {can('kds.ticket.update') && <button className={t.status === 'new' ? 'ghost big' : 'big'} disabled={busy} onClick={() => move(t)}>{t.status === 'new' ? 'Start cooking' : 'Ready'}</button>}
              </article>
            );
          })}
        </div>
      )}
    </Page>
  );
}
