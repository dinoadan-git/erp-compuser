import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EstatusOrden } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { siguienteFolio } from '../../lib/folios.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { aplicarMovimiento } from '../../lib/inventario.js';
import { notificar } from '../../lib/notificaciones.js';
import { corteAbierto, requiereCajaAbierta, CAJA_CERRADA_EFECTIVO } from '../ventas/ventas.service.js';

export const ordenesRouter = Router();
ordenesRouter.use(requireAuth);

// Transiciones de estatus permitidas (maquina de estados de la orden).
// No se puede retroceder; solo se permiten los pasos del flujo. La unica
// "vuelta" valida es pruebas de calidad fallidas -> reparacion (del documento).
const TRANSICIONES: Record<EstatusOrden, EstatusOrden[]> = {
  RECIBIDO: ['EN_DIAGNOSTICO', 'CANCELADO'],
  EN_DIAGNOSTICO: ['ESPERANDO_AUTORIZACION', 'EN_TRAMITE_GARANTIA_EPSON', 'LISTO_ENTREGA_SIN_REPARAR', 'CANCELADO'],
  ESPERANDO_AUTORIZACION: ['EN_REPARACION', 'ESPERANDO_REFACCION', 'LISTO_ENTREGA_SIN_REPARAR', 'CANCELADO'],
  EN_TRAMITE_GARANTIA_EPSON: ['ESPERANDO_REFACCION', 'EN_REPARACION', 'CANCELADO'],
  ESPERANDO_REFACCION: ['EN_REPARACION', 'CANCELADO'],
  EN_REPARACION: ['EN_PRUEBAS_CALIDAD', 'ESPERANDO_REFACCION', 'CANCELADO'],
  EN_PRUEBAS_CALIDAD: ['LISTO_ENTREGA_REPARADO', 'EN_REPARACION', 'CANCELADO'],
  LISTO_ENTREGA_REPARADO: ['ENTREGADO', 'ABANDONO'],
  LISTO_ENTREGA_SIN_REPARAR: ['ENTREGADO', 'ABANDONO'],
  ENTREGADO: [],
  ABANDONO: ['ENTREGADO', 'CANCELADO'],
  CANCELADO: [],
};

// Consultar las transiciones permitidas (para que el frontend muestre opciones validas).
ordenesRouter.get('/transiciones', (_req, res) => res.json(TRANSICIONES));

// Lista de tecnicos activos (para asignar en la orden). Accesible a recepcion.
ordenesRouter.get('/tecnicos', async (_req, res, next) => {
  try {
    const tecnicos = await prisma.usuario.findMany({
      where: { activo: true, roles: { has: 'TECNICO' } },
      select: { id: true, nombre: true },
      orderBy: { nombre: 'asc' },
    });
    // Tickets activos asignados a cada tecnico (para el selector "Tecnico asignado").
    const counts = await prisma.ordenTrabajo.groupBy({
      by: ['tecnicoId'],
      where: { estatus: { notIn: ['ENTREGADO', 'CANCELADO', 'ABANDONO'] }, tecnicoId: { not: null } },
      _count: { _all: true },
    });
    const map = new Map(counts.map((c) => [c.tecnicoId, c._count._all]));
    res.json(tecnicos.map((t) => ({ ...t, ticketsActivos: map.get(t.id) ?? 0 })));
  } catch (e) { next(e); }
});

// Estatus que disparan aviso al cliente (segun el catalogo del documento).
const AVISA_CLIENTE: Record<EstatusOrden, boolean> = {
  RECIBIDO: true,
  EN_DIAGNOSTICO: true,
  ESPERANDO_AUTORIZACION: true,
  EN_TRAMITE_GARANTIA_EPSON: true,
  ESPERANDO_REFACCION: true,
  EN_REPARACION: false,
  EN_PRUEBAS_CALIDAD: false,
  LISTO_ENTREGA_REPARADO: true,
  LISTO_ENTREGA_SIN_REPARAR: true,
  ENTREGADO: true,
  ABANDONO: true,
  CANCELADO: true,
};

const recepcionSchema = z.object({
  clienteId: z.coerce.number(),
  equipoId: z.coerce.number(),
  fallaReportada: z.string().min(1),
  estadoFisico: z.string().optional(),
  accesorios: z.string().optional(),
  tipoGarantia: z.enum(['NINGUNA', 'EPSON', 'TALLER']).default('NINGUNA'),
  tecnicoId: z.coerce.number().optional(),
  recibidoPorId: z.coerce.number().optional(),
  prometidaEn: z.coerce.date().optional(),
  // quien entrega el equipo, si no es el cliente registrado
  entregaNombre: z.string().optional(),
  entregaTelefono: z.string().optional(),
  // diagnostico / anticipo capturados en recepcion
  diagnostico: z.string().optional(),
  costoDiagnostico: z.coerce.number().min(0).default(200),
  anticipo: z.coerce.number().min(0).default(0),
  anticipoForma: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'CREDITO', 'MIXTO']).default('EFECTIVO'),
});

// Recepcion de un equipo -> genera folio consecutivo y token QR.
ordenesRouter.post('/', async (req, res, next) => {
  try {
    const { anticipo, anticipoForma, ...data } = recepcionSchema.parse(req.body);
    // Un anticipo en efectivo exige caja abierta; con otra forma se permite.
    const corte = await corteAbierto(req.user!.id);
    if (anticipo > 0 && requiereCajaAbierta([anticipoForma]) && !corte) {
      return res.status(409).json({ error: CAJA_CERRADA_EFECTIVO });
    }
    const folio = await siguienteFolio('ORDEN', 'OT-');
    const orden = await prisma.ordenTrabajo.create({
      data: {
        ...data,
        anticipo,
        folio,
        qrToken: randomUUID(),
        bitacora: { create: { estatus: 'RECIBIDO', nota: 'Equipo recibido', usuarioId: req.user!.id } },
        // El anticipo queda ligado al corte del dia para reportarse en el corte.
        ...(anticipo > 0 ? { anticipoReg: { create: { monto: anticipo, forma: anticipoForma, corteCajaId: corte?.id, usuarioId: req.user!.id } } } : {}),
      },
      include: { bitacora: true, cliente: true, equipo: true, anticipoReg: true },
    });
    await notificar({ evento: 'recepcion', orden });
    res.status(201).json(orden);
  } catch (e) { next(e); }
});

ordenesRouter.get('/', async (req, res, next) => {
  try {
    const { estatus, tecnicoId, clienteId, tipoGarantia, desde, hasta, q } = req.query as Record<string, string>;
    const recibidaEn = (desde || hasta) ? {
      gte: desde ? new Date(desde) : undefined,
      lte: hasta ? new Date(`${hasta}T23:59:59`) : undefined,
    } : undefined;
    const texto = q?.trim();
    const ordenes = await prisma.ordenTrabajo.findMany({
      where: {
        estatus: estatus ? (estatus as EstatusOrden) : undefined,
        tecnicoId: tecnicoId ? Number(tecnicoId) : undefined,
        clienteId: clienteId ? Number(clienteId) : undefined,
        tipoGarantia: tipoGarantia ? (tipoGarantia as any) : undefined,
        recibidaEn,
        ...(texto ? { OR: [
          { folio: { contains: texto, mode: 'insensitive' } },
          { cliente: { nombre: { contains: texto, mode: 'insensitive' } } },
          { equipo: { numeroSerie: { contains: texto, mode: 'insensitive' } } },
          { equipo: { modelo: { contains: texto, mode: 'insensitive' } } },
        ] } : {}),
      },
      include: {
        cliente: true, equipo: true,
        tecnico: { select: { id: true, nombre: true } },
        recibidoPor: { select: { id: true, nombre: true } },
        consumos: { select: { cantidad: true, precioUnit: true } },
        venta: { select: { total: true, pagos: { select: { monto: true } } } },
      },
      orderBy: { recibidaEn: 'desc' },
      take: 500,
    });
    // Saldo pendiente por orden: si ya hay venta, total - pagado; si no, el
    // importe estimado (refacciones + mano de obra/diagnóstico, IVA incl.) menos
    // el anticipo. Las órdenes canceladas no deben saldo.
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const conSaldo = ordenes.map((o) => {
      let saldo = 0;
      if (o.estatus !== 'CANCELADO') {
        if (o.venta) {
          const pagado = o.venta.pagos.reduce((s, p) => s + Number(p.monto), 0);
          saldo = Math.max(0, r2(Number(o.venta.total) - pagado));
        } else {
          const parts = o.consumos.reduce((s, c) => s + Number(c.cantidad) * Number(c.precioUnit), 0);
          const labor = Number(o.cotizacionTotal) > 0 ? Number(o.cotizacionTotal) : Number(o.costoDiagnostico) || 0;
          const estTotal = r2((parts + labor) * 1.16);
          saldo = Math.max(0, r2(estTotal - Number(o.anticipo)));
        }
      }
      const { consumos, venta, ...rest } = o as any;
      return { ...rest, cobrada: !!venta, saldo };
    });
    res.json(conSaldo);
  } catch (e) { next(e); }
});

ordenesRouter.get('/:id', async (req, res, next) => {
  try {
    const orden = await prisma.ordenTrabajo.findUnique({
      where: { id: Number(req.params.id) },
      include: {
        cliente: true, equipo: true, tecnico: { select: { id: true, nombre: true } },
        recibidoPor: { select: { id: true, nombre: true } },
        bitacora: { orderBy: { creadoEn: 'desc' }, include: { usuario: { select: { nombre: true } } } },
        consumos: { include: { producto: true } },
        venta: { include: { pagos: true } },
        anticipoReg: true,
      },
    });
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });
    const notificaciones = await prisma.notificacion.findMany({ where: { ordenId: orden.id }, orderBy: { creadoEn: 'desc' } });
    res.json({ ...orden, notificaciones });
  } catch (e) { next(e); }
});

// Cambio de estatus con registro en bitacora.
const cambioEstatusSchema = z.object({
  estatus: z.enum([
    'RECIBIDO', 'EN_DIAGNOSTICO', 'ESPERANDO_AUTORIZACION', 'EN_TRAMITE_GARANTIA_EPSON',
    'ESPERANDO_REFACCION', 'EN_REPARACION', 'EN_PRUEBAS_CALIDAD', 'LISTO_ENTREGA_REPARADO',
    'LISTO_ENTREGA_SIN_REPARAR', 'ENTREGADO', 'ABANDONO', 'CANCELADO',
  ]),
  nota: z.string().optional(),
  soloInterno: z.boolean().optional(),
});

ordenesRouter.post('/:id/estatus', async (req, res, next) => {
  try {
    const { estatus, nota, soloInterno } = cambioEstatusSchema.parse(req.body);
    const id = Number(req.params.id);
    // Validar la transicion: no se puede retroceder ni saltar fuera del flujo.
    const actual = await prisma.ordenTrabajo.findUnique({ where: { id }, select: { estatus: true } });
    if (!actual) return res.status(404).json({ error: 'Orden no encontrada' });
    if (actual.estatus === estatus) return res.status(400).json({ error: 'La orden ya está en ese estatus' });
    if (!TRANSICIONES[actual.estatus].includes(estatus)) {
      return res.status(400).json({ error: `No se puede cambiar de "${actual.estatus}" a "${estatus}". Transiciones permitidas: ${TRANSICIONES[actual.estatus].join(', ') || '(ninguna, estatus final)'}` });
    }
    const orden = await prisma.ordenTrabajo.update({
      where: { id },
      data: {
        estatus,
        entregadaEn: estatus === 'ENTREGADO' ? new Date() : undefined,
        bitacora: { create: { estatus, nota, soloInterno: soloInterno ?? false, usuarioId: req.user!.id } },
      },
      include: { cliente: true, equipo: true },
    });
    // Notificar al cliente en los eventos clave.
    if (estatus === 'ESPERANDO_AUTORIZACION') await notificar({ evento: 'autorizacion', orden });
    else if (estatus === 'LISTO_ENTREGA_REPARADO' || estatus === 'LISTO_ENTREGA_SIN_REPARAR') await notificar({ evento: 'listo', orden });
    res.json({ orden, avisaCliente: AVISA_CLIENTE[estatus] });
  } catch (e) { next(e); }
});

// Asignar tecnico responsable (recepcion/admin).
ordenesRouter.post('/:id/tecnico', requireRole('RECEPCION', 'ADMINISTRADOR'), async (req, res, next) => {
  try {
    const tecnicoId = z.coerce.number().parse(req.body.tecnicoId);
    const orden = await prisma.ordenTrabajo.update({
      where: { id: Number(req.params.id) },
      data: { tecnicoId, bitacora: { create: { estatus: (await prisma.ordenTrabajo.findUnique({ where: { id: Number(req.params.id) } }))!.estatus, nota: 'Tecnico asignado', soloInterno: true, usuarioId: req.user!.id } } },
    });
    res.json(orden);
  } catch (e) { next(e); }
});

// Tomar la orden: el usuario actual (tecnico) se asigna a si mismo.
ordenesRouter.post('/:id/tomar', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const actual = await prisma.ordenTrabajo.findUnique({ where: { id } });
    if (!actual) return res.status(404).json({ error: 'Orden no encontrada' });
    const orden = await prisma.ordenTrabajo.update({
      where: { id },
      data: { tecnicoId: req.user!.id, bitacora: { create: { estatus: actual.estatus, nota: `Tomada por ${req.user!.nombre}`, soloInterno: true, usuarioId: req.user!.id } } },
    });
    res.json(orden);
  } catch (e) { next(e); }
});

// Editar datos de la orden (diagnostico, cotizacion, autorizacion, etc.).
// Una vez que la orden esta reparada/entregada, el diagnostico/cotizacion y las
// refacciones quedan bloqueados para todos salvo ADMINISTRADOR.
const BLOQUEO_EDICION: EstatusOrden[] = ['LISTO_ENTREGA_REPARADO', 'ENTREGADO'];
async function bloqueoEdicion(ordenId: number, user: { roles: string[] }): Promise<{ notFound?: boolean; bloqueado?: boolean }> {
  const o = await prisma.ordenTrabajo.findUnique({ where: { id: ordenId }, select: { estatus: true } });
  if (!o) return { notFound: true };
  if (BLOQUEO_EDICION.includes(o.estatus) && !user.roles.includes('ADMINISTRADOR')) return { bloqueado: true };
  return {};
}
const MSG_BLOQUEO = 'La orden ya está reparada/entregada: solo un administrador puede editar diagnóstico, cotización o refacciones.';

ordenesRouter.patch('/:id', async (req, res, next) => {
  try {
    const ordenId = Number(req.params.id);
    const chk = await bloqueoEdicion(ordenId, req.user!);
    if (chk.notFound) return res.status(404).json({ error: 'Orden no encontrada' });
    if (chk.bloqueado) return res.status(403).json({ error: MSG_BLOQUEO });
    const d = z.object({
      fallaReportada: z.string().min(1).optional(),
      estadoFisico: z.string().optional(),
      diagnostico: z.string().optional(),
      costoDiagnostico: z.coerce.number().min(0).optional(),
      cotizacionTotal: z.coerce.number().min(0).optional(),
      tipoGarantia: z.enum(['NINGUNA', 'EPSON', 'TALLER']).optional(),
      prometidaEn: z.coerce.date().optional(),
      autorizadaPor: z.string().optional(),
      autorizada: z.boolean().optional(),
    }).parse(req.body);
    const { autorizada, ...campos } = d;
    const orden = await prisma.ordenTrabajo.update({
      where: { id: ordenId },
      data: { ...campos, ...(autorizada ? { autorizadaEn: new Date() } : {}) },
    });
    res.json(orden);
  } catch (e) { next(e); }
});

// Consumir una refaccion del inventario dentro de la orden.
ordenesRouter.post('/:id/consumos', async (req, res, next) => {
  try {
    const ordenId = Number(req.params.id);
    const chk = await bloqueoEdicion(ordenId, req.user!);
    if (chk.notFound) return res.status(404).json({ error: 'Orden no encontrada' });
    if (chk.bloqueado) return res.status(403).json({ error: MSG_BLOQUEO });
    const { productoId, cantidad, requiereAutorizacion } = z.object({
      productoId: z.coerce.number(), cantidad: z.coerce.number().positive(),
      // Si la orden está en reparación y esta nueva refacción requiere visto bueno
      // del cliente, la orden regresa a "Esperando autorización".
      requiereAutorizacion: z.boolean().optional(),
    }).parse(req.body);

    const producto = await prisma.producto.findUnique({ where: { id: productoId }, include: { existencia: true, precios: true } });
    if (!producto) return res.status(404).json({ error: 'Producto no encontrado' });

    const controlaStock = producto.tipo !== 'SERVICIO' && producto.controlStock;
    if (controlaStock && Number(producto.existencia?.disponible ?? 0) < cantidad) {
      return res.status(400).json({ error: `Stock insuficiente de ${producto.nombre} (disponible ${Number(producto.existencia?.disponible ?? 0)})` });
    }
    const costoUnit = Number(producto.costoPromedio);
    const precioUnit = Number(producto.precios.find((p) => p.lista === 'PUBLICO')?.precio ?? 0);
    const actual = await prisma.ordenTrabajo.findUnique({ where: { id: ordenId }, select: { estatus: true } });

    const consumo = await prisma.$transaction(async (tx) => {
      const c = await tx.consumoRefaccion.create({ data: { ordenId, productoId, cantidad, costoUnit, precioUnit } });
      if (controlaStock) {
        await aplicarMovimiento(tx, { productoId, tipo: 'SALIDA', cantidad, motivo: `Refaccion orden ${ordenId}`, refTipo: 'ORDEN', refId: String(ordenId), usuarioId: req.user!.id });
      }
      return c;
    });

    // Nueva refacción durante la reparación que requiere autorización del cliente:
    // la orden regresa a "Esperando autorización" y se avisa al cliente.
    let regresoAutorizacion = false;
    if (requiereAutorizacion && actual?.estatus === 'EN_REPARACION') {
      await prisma.ordenTrabajo.update({
        where: { id: ordenId },
        data: {
          estatus: 'ESPERANDO_AUTORIZACION',
          bitacora: { create: { estatus: 'ESPERANDO_AUTORIZACION', nota: `Nueva refacción "${producto.nombre}": requiere autorización del cliente`, usuarioId: req.user!.id } },
        },
      });
      try {
        const ordenFull = await prisma.ordenTrabajo.findUnique({ where: { id: ordenId }, include: { cliente: true, equipo: true } });
        if (ordenFull) await notificar({ evento: 'autorizacion', orden: ordenFull });
      } catch { /* la notificación no debe bloquear el consumo */ }
      regresoAutorizacion = true;
    }
    res.status(201).json({ ...consumo, regresoAutorizacion });
  } catch (e) { next(e); }
});

// Editar el precio unitario de un consumo (p. ej. mano de obra / servicio).
ordenesRouter.put('/:id/consumos/:consumoId', async (req, res, next) => {
  try {
    const ordenId = Number(req.params.id);
    const chk = await bloqueoEdicion(ordenId, req.user!);
    if (chk.notFound) return res.status(404).json({ error: 'Orden no encontrada' });
    if (chk.bloqueado) return res.status(403).json({ error: MSG_BLOQUEO });
    const { precioUnit } = z.object({ precioUnit: z.coerce.number().min(0) }).parse(req.body);
    const consumo = await prisma.consumoRefaccion.findFirst({ where: { id: Number(req.params.consumoId), ordenId } });
    if (!consumo) return res.status(404).json({ error: 'Consumo no encontrado' });
    const upd = await prisma.consumoRefaccion.update({ where: { id: consumo.id }, data: { precioUnit } });
    res.json(upd);
  } catch (e) { next(e); }
});

// Eliminar un consumo de la orden (reingresa el inventario si controla stock).
ordenesRouter.delete('/:id/consumos/:consumoId', async (req, res, next) => {
  try {
    const ordenId = Number(req.params.id);
    const chk = await bloqueoEdicion(ordenId, req.user!);
    if (chk.notFound) return res.status(404).json({ error: 'Orden no encontrada' });
    if (chk.bloqueado) return res.status(403).json({ error: MSG_BLOQUEO });
    const consumo = await prisma.consumoRefaccion.findFirst({ where: { id: Number(req.params.consumoId), ordenId }, include: { producto: true } });
    if (!consumo) return res.status(404).json({ error: 'Consumo no encontrado' });
    const controlaStock = consumo.producto.tipo !== 'SERVICIO' && consumo.producto.controlStock;
    await prisma.$transaction(async (tx) => {
      await tx.consumoRefaccion.delete({ where: { id: consumo.id } });
      if (controlaStock) {
        await aplicarMovimiento(tx, { productoId: consumo.productoId, tipo: 'ENTRADA', cantidad: Number(consumo.cantidad), motivo: `Reversa refaccion orden ${ordenId}`, refTipo: 'ORDEN', refId: String(ordenId), usuarioId: req.user!.id });
      }
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default ordenesRouter;
