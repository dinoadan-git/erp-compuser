import { useEffect, useState } from 'react';
import { api } from '../lib/api';

const money = (n: any) => `$${Number(n || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const fechaHora = (d: any) => d ? new Date(d).toLocaleString('es-MX') : '—';

// Conceptos drilleables del cálculo de caja.
const CONCEPTOS: { key: string; label: string; signo: 1 | -1 | 0 }[] = [
  { key: 'efectivo', label: 'Ventas en efectivo', signo: 1 },
  { key: 'anticipos', label: 'Anticipos de órdenes', signo: 0 },
  { key: 'tarjeta', label: 'Ventas con tarjeta', signo: 0 },
  { key: 'transferencia', label: 'Ventas con transferencia', signo: 0 },
  { key: 'abonos', label: 'Abonos a caja', signo: 1 },
  { key: 'retiros', label: 'Retiros de caja', signo: -1 },
];

export default function Caja() {
  const [caja, setCaja] = useState<any>(null);
  const [des, setDes] = useState<any>(null); // desglose del corte abierto
  const [fondo, setFondo] = useState('0');
  const [arqueo, setArqueo] = useState('');
  const [msg, setMsg] = useState('');
  const [finSemana, setFinSemana] = useState(() => new Date());
  const [cortes, setCortes] = useState<any[]>([]);
  // Modales
  const [concepto, setConcepto] = useState<{ des: any; foco: string | null } | null>(null);
  const [detalle, setDetalle] = useState<any>(null);

  const iniSemana = new Date(finSemana); iniSemana.setDate(iniSemana.getDate() - 6);

  const cargarCaja = async () => {
    try {
      const { data } = await api.get('/ventas/caja/actual');
      setCaja(data);
      if (data?.id) { const d = await api.get(`/ventas/caja/${data.id}/desglose`); setDes(d.data); }
      else setDes(null);
    } catch { /* ignore */ }
  };
  const cargarCortes = () => api.get('/ventas/caja/cortes', { params: { desde: ymd(iniSemana), hasta: ymd(finSemana) } })
    .then((r) => setCortes(r.data)).catch(() => {});
  useEffect(() => { cargarCaja(); }, []);
  useEffect(() => { cargarCortes(); /* eslint-disable-next-line */ }, [finSemana]);

  async function abrir() {
    try { await api.post('/ventas/caja/abrir', { fondoApertura: Number(fondo) }); setMsg('Caja abierta'); cargarCaja(); cargarCortes(); }
    catch (e: any) { setMsg(e?.response?.data?.error ?? 'Error'); }
  }
  async function cerrar() {
    try {
      const { data } = await api.post('/ventas/caja/cerrar', { arqueo: Number(arqueo) });
      setMsg(`Caja cerrada. Esperado efectivo: ${money(data.esperadoEfectivo)} · Diferencia: ${money(data.corte.diferencia)}`);
      setArqueo(''); cargarCaja(); cargarCortes();
    } catch (e: any) { setMsg(e?.response?.data?.error ?? 'Error'); }
  }
  async function movimiento(tipo: 'ingreso' | 'retiro') {
    const etiqueta = tipo === 'ingreso' ? 'Abono / ingreso de efectivo' : 'Retiro de efectivo';
    const v = window.prompt(`${etiqueta} — monto:`);
    if (!v) return;
    const nota = window.prompt('Nota / motivo (opcional):') || undefined;
    try { await api.post(`/ventas/caja/${tipo}`, { monto: Number(v), nota }); setMsg(`${etiqueta}: ${money(v)}`); cargarCaja(); cargarCortes(); }
    catch (e: any) { setMsg(e?.response?.data?.error ?? 'Error'); }
  }

  async function verCorteHistorial(corteId: number) {
    try { const { data } = await api.get(`/ventas/caja/${corteId}/desglose`); setConcepto({ des: data, foco: null }); }
    catch (e: any) { setMsg(e?.response?.data?.error ?? 'Error'); }
  }

  const semanaActual = ymd(finSemana) === ymd(new Date());
  const rango = `${iniSemana.toLocaleDateString('es-MX', { day: '2-digit', month: 'short' })} – ${finSemana.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' })}`;
  const t = des?.totales;

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-bold">Caja</h1>
        <p className="text-sm text-slate-500">Apertura, cierre, abonos y retiros de efectivo, e historial de cortes.</p>
      </div>
      {msg && <div className="mb-4 rounded-xl bg-primary-50 px-4 py-3 text-sm text-primary-800 ring-1 ring-primary-100">{msg}</div>}

      {caja ? (
        <div className="card mb-6">
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <span className="pill pill-green">Caja abierta</span>
            <span className="text-sm text-slate-500">Abierta {fechaHora(caja.abiertoEn)}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button onClick={() => movimiento('ingreso')} className="btn-ghost text-xs">+ Abono a caja</button>
              <button onClick={() => movimiento('retiro')} className="btn-ghost text-xs">− Retiro</button>
              <input className="w-28" placeholder="Arqueo $" value={arqueo} onChange={(e) => setArqueo(e.target.value)} />
              <button onClick={cerrar} className="btn-danger">Cerrar caja</button>
            </div>
          </div>

          {/* Conceptos del cálculo de caja */}
          <div className="rounded-xl border border-slate-200 divide-y divide-slate-100">
            <ConceptoRow label="Fondo inicial" monto={t?.fondo} />
            {CONCEPTOS.map((c) => {
              const items = des?.[c.key] ?? [];
              return (
                <ConceptoRow key={c.key} label={c.label} monto={t?.[c.key]} signo={c.signo} count={items.length}
                  onVer={items.length ? () => setConcepto({ des, foco: c.key }) : undefined} />
              );
            })}
            <div className="flex items-center justify-between px-4 py-3 bg-slate-50">
              <span className="font-semibold text-slate-800">En caja (esperado efectivo)</span>
              <span className="text-lg font-bold text-slate-900">{money(t?.esperadoEfectivo)}</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="card mb-6 flex flex-wrap items-center gap-3">
          <span className="pill pill-gray">Caja cerrada</span>
          <span className="text-sm text-slate-500">Abre la caja para poder cobrar en efectivo.</span>
          <div className="ml-auto flex items-center gap-2">
            <input className="w-32" placeholder="Fondo inicial $" value={fondo} onChange={(e) => setFondo(e.target.value)} />
            <button onClick={abrir} className="btn-primary">Abrir caja</button>
          </div>
        </div>
      )}

      {/* Historial de cortes */}
      <div className="card p-0 overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <h2 className="font-semibold text-slate-800">Historial de cortes</h2>
          <div className="flex items-center gap-2 text-sm">
            <button onClick={() => { const d = new Date(finSemana); d.setDate(d.getDate() - 7); setFinSemana(d); }} className="btn-ghost px-2 py-1">← Semana anterior</button>
            <span className="min-w-[11rem] text-center font-medium text-slate-600">{rango}</span>
            <button onClick={() => { const d = new Date(finSemana); d.setDate(d.getDate() + 7); setFinSemana(d); }} disabled={semanaActual} className="btn-ghost px-2 py-1 disabled:opacity-40">Semana siguiente →</button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="tbl min-w-[980px]">
            <thead>
              <tr><th>Apertura</th><th>Cierre</th><th>Usuario</th><th className="text-right">Fondo</th><th className="text-right">Efectivo</th><th className="text-right">Tarjeta</th><th className="text-right">Abonos</th><th className="text-right">Retiros</th><th className="text-right">Esperado</th><th className="text-right">Arqueo</th><th className="text-right">Dif.</th><th>Estado</th><th></th></tr>
            </thead>
            <tbody>
              {cortes.map((c) => (
                <tr key={c.id}>
                  <td className="whitespace-nowrap text-xs">{fechaHora(c.abiertoEn)}</td>
                  <td className="whitespace-nowrap text-xs">{c.cerradoEn ? fechaHora(c.cerradoEn) : '—'}</td>
                  <td>{c.usuario?.nombre ?? '—'}</td>
                  <td className="text-right">{money(c.fondoApertura)}</td>
                  <td className="text-right">{money(c.calc?.efectivo)}</td>
                  <td className="text-right">{money(c.calc?.tarjeta)}</td>
                  <td className="text-right">{money(c.ingresos)}</td>
                  <td className="text-right">{money(c.retiros)}</td>
                  <td className="text-right font-medium">{money(c.calc?.esperadoEfectivo)}</td>
                  <td className="text-right">{c.arqueo != null ? money(c.arqueo) : '—'}</td>
                  <td className={`text-right font-semibold ${Number(c.diferencia) < 0 ? 'text-red-600' : Number(c.diferencia) > 0 ? 'text-amber-600' : 'text-slate-500'}`}>{c.diferencia != null ? money(c.diferencia) : '—'}</td>
                  <td><span className={`pill ${c.cerradoEn ? 'pill-gray' : 'pill-green'}`}>{c.cerradoEn ? 'Cerrada' : 'Abierta'}</span></td>
                  <td className="text-right"><button onClick={() => verCorteHistorial(c.id)} className="text-sm font-medium text-primary-600 hover:text-primary-700">Ver</button></td>
                </tr>
              ))}
              {cortes.length === 0 && <tr><td colSpan={13} className="px-4 py-8 text-center text-slate-400">Sin cortes en esta semana</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {concepto && <DesgloseModal des={concepto.des} foco={concepto.foco} onClose={() => setConcepto(null)} onVer={(it) => setDetalle(it)} />}
      {detalle && <DetalleModal item={detalle} onClose={() => setDetalle(null)} />}
    </div>
  );
}

function ConceptoRow({ label, monto, signo = 0, count, onVer }: { label: string; monto: any; signo?: 1 | -1 | 0; count?: number; onVer?: () => void }) {
  const color = signo === -1 ? 'text-red-600' : signo === 1 ? 'text-slate-800' : 'text-slate-700';
  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <span className="text-sm text-slate-600">{label}{count != null && <span className="ml-1 text-xs text-slate-400">({count})</span>}</span>
      <span className={`ml-auto text-sm font-semibold tabular-nums ${color}`}>{signo === -1 ? '− ' : ''}{money(monto)}</span>
      {onVer
        ? <button onClick={onVer} className="btn-ghost px-3 py-1 text-xs">Ver</button>
        : <span className="w-[3.4rem]" />}
    </div>
  );
}

const CONCEPTO_LABEL: Record<string, string> = {
  efectivo: 'Ventas en efectivo', anticipos: 'Anticipos de órdenes', tarjeta: 'Ventas con tarjeta',
  transferencia: 'Ventas con transferencia', abonos: 'Abonos a caja', retiros: 'Retiros de caja',
};

// Modal que lista los registros individuales de uno o todos los conceptos.
function DesgloseModal({ des, foco, onClose, onVer }: { des: any; foco: string | null; onClose: () => void; onVer: (item: any) => void }) {
  const keys = foco ? [foco] : ['efectivo', 'anticipos', 'tarjeta', 'transferencia', 'abonos', 'retiros'];
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="card my-8 w-full max-w-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between">
          <h2 className="text-lg font-bold">{foco ? CONCEPTO_LABEL[foco] : 'Desglose del corte'}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        <div className="space-y-5">
          {keys.map((k) => {
            const items: any[] = des[k] ?? [];
            const total = items.reduce((s, x) => s + Number(x.monto), 0);
            return (
              <div key={k}>
                {!foco && <div className="mb-1 flex items-center justify-between"><h3 className="font-semibold text-slate-800">{CONCEPTO_LABEL[k]}</h3><span className="text-sm font-semibold text-slate-600">{money(total)} · {items.length}</span></div>}
                {items.length === 0 ? (
                  <p className="text-sm text-slate-400">Sin registros.</p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-slate-200">
                    <table className="tbl">
                      <thead><tr><th>Fecha</th><th>{k === 'abonos' || k === 'retiros' ? 'Nota' : (k === 'anticipos' ? 'Orden / Cliente' : 'Venta / Cliente')}</th><th className="text-right">Monto</th><th></th></tr></thead>
                      <tbody>
                        {items.map((it, i) => (
                          <tr key={i}>
                            <td className="whitespace-nowrap text-xs">{fechaHora(it.fecha)}</td>
                            <td>
                              {it.kind === 'movimiento'
                                ? <span>{it.nota || '(sin nota)'} <span className="text-xs text-slate-400">· {it.usuario}</span></span>
                                : <span><span className="folio-link">#{it.folio}</span> <span className="text-slate-500">· {it.cliente}</span>{it.forma ? <span className="ml-1 text-xs text-slate-400">({it.forma})</span> : null}</span>}
                            </td>
                            <td className="text-right font-semibold tabular-nums">{money(it.monto)}</td>
                            <td className="text-right"><button onClick={() => onVer(it)} className="btn-ghost px-2.5 py-1 text-xs">Ver</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Modal del detalle de un registro individual (venta, orden o movimiento).
function DetalleModal({ item, onClose }: { item: any; onClose: () => void }) {
  const [data, setData] = useState<any>(item.kind === 'movimiento' ? item : null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (item.kind === 'venta') api.get(`/ventas/${item.id}`).then((r) => setData(r.data)).catch(() => setErr('No se pudo cargar la venta'));
    else if (item.kind === 'orden') api.get(`/ordenes/${item.id}`).then((r) => setData(r.data)).catch(() => setErr('No se pudo cargar la orden'));
  }, [item]);
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="card my-8 w-full max-w-lg text-sm" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between">
          <h2 className="text-lg font-bold">
            {item.kind === 'movimiento' ? (item.nota ? 'Movimiento de caja' : 'Movimiento de caja') : `${item.kind === 'orden' ? 'Orden' : 'Venta'} #${item.folio}`}
          </h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        {err && <p className="text-red-600">{err}</p>}
        {!data ? (!err && <p className="text-slate-400">Cargando…</p>) : item.kind === 'movimiento' ? (
          <div className="space-y-1">
            <Fila k="Monto" v={money(data.monto)} />
            <Fila k="Nota" v={data.nota || '(sin nota)'} />
            <Fila k="Registró" v={data.usuario} />
            <Fila k="Fecha" v={fechaHora(data.fecha)} />
          </div>
        ) : item.kind === 'venta' ? (
          <div className="space-y-2">
            <Fila k="Tipo" v={data.tipo} />
            <Fila k="Fecha" v={fechaHora(data.creadoEn)} />
            <Fila k="Cliente" v={data.cliente?.nombre ?? 'Mostrador'} />
            {data.cajero?.nombre && <Fila k="Cajero" v={data.cajero.nombre} />}
            <div className="mt-2 overflow-x-auto rounded-lg border border-slate-200">
              <table className="tbl"><thead><tr><th>Concepto</th><th className="text-right">Cant.</th><th className="text-right">Importe</th></tr></thead>
                <tbody>{(data.detalles || []).map((d: any) => (
                  <tr key={d.id}><td>{d.descripcion || d.producto?.nombre}</td><td className="text-right">{Number(d.cantidad)}</td><td className="text-right">{money(d.importe)}</td></tr>
                ))}</tbody>
              </table>
            </div>
            <div className="flex justify-between border-t border-slate-100 pt-2 text-base font-bold"><span>Total</span><span>{money(data.total)}</span></div>
            {(data.pagos || []).map((p: any) => <Fila key={p.id} k={`Pago (${p.forma})`} v={money(p.monto)} />)}
          </div>
        ) : (
          <div className="space-y-1">
            <Fila k="Estatus" v={ESTATUS_LABEL[data.estatus] ?? data.estatus} />
            <Fila k="Cliente" v={data.cliente?.nombre ?? '—'} />
            <Fila k="Equipo" v={`${data.equipo?.tipo ?? ''} ${data.equipo?.marca ?? ''} ${data.equipo?.modelo ?? ''} (${data.equipo?.numeroSerie || 's/n'})`} />
            <Fila k="Falla" v={data.fallaReportada} />
            <Fila k="Anticipo" v={money(data.anticipo)} />
            <Fila k="Costo diagnóstico" v={money(data.costoDiagnostico)} />
            <Fila k="Cotización" v={money(data.cotizacionTotal)} />
            <Fila k="Recibida" v={fechaHora(data.recibidaEn)} />
          </div>
        )}
      </div>
    </div>
  );
}

const ESTATUS_LABEL: Record<string, string> = {
  RECIBIDO: 'Recibido', EN_DIAGNOSTICO: 'En diagnóstico', ESPERANDO_AUTORIZACION: 'Esperando autorización',
  EN_TRAMITE_GARANTIA_EPSON: 'Trámite garantía EPSON', ESPERANDO_REFACCION: 'Esperando refacción',
  EN_REPARACION: 'En reparación', EN_PRUEBAS_CALIDAD: 'En pruebas de calidad',
  LISTO_ENTREGA_REPARADO: 'Listo (reparado)', LISTO_ENTREGA_SIN_REPARAR: 'Listo (sin reparar)',
  ENTREGADO: 'Entregado', ABANDONO: 'Abandono', CANCELADO: 'Cancelado',
};

function Fila({ k, v }: { k: string; v: any }) {
  return <div className="flex justify-between gap-4"><span className="text-slate-500">{k}</span><span className="text-right font-medium text-slate-800">{v}</span></div>;
}
