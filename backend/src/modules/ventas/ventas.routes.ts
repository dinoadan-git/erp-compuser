import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { siguienteFolio } from '../../lib/folios.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { aplicarMovimiento, calcularTotales, corteAbierto, requiereCajaAbierta, CAJA_CERRADA_EFECTIVO, r2, type ItemVenta } from './ventas.service.js';
import { notificar } from '../../lib/notificaciones.js';

export const ventasRouter = Router();
ventasRouter.use(requireAuth);

// ------------------------------------------------------------------
// CORTE DE CAJA
// ------------------------------------------------------------------

ventasRouter.get('/caja/actual', async (req, res, next) => {
  try {
    const corte = await corteAbierto(req.user!.id);
    if (!corte) return res.json(null);
    // Totales acumulados del corte en curso (ventas + anticipos de ordenes).
    const pagos = await prisma.pagoVenta.findMany({ where: { venta: { corteCajaId: corte.id } } });
    const anticipos = await prisma.anticipoOrden.findMany({ where: { corteCajaId: corte.id } });
    const sum = (arr: { forma: string; monto: any }[], forma: string) =>
      arr.filter((p) => p.forma === forma).reduce((s, p) => s + Number(p.monto), 0);
    const efectivo = r2(sum(pagos, 'EFECTIVO') + sum(anticipos, 'EFECTIVO'));
    const tarjeta = r2(sum(pagos, 'TARJETA') + sum(anticipos, 'TARJETA'));
    const anticiposEfectivo = r2(sum(anticipos, 'EFECTIVO'));
    const esperadoEfectivo = r2(Number(corte.fondoApertura) + efectivo + Number(corte.ingresos) - Number(corte.retiros));
    res.json({ ...corte, resumen: { efectivo, tarjeta, anticiposEfectivo, anticiposTotal: r2(anticipos.reduce((s, a) => s + Number(a.monto), 0)), esperadoEfectivo } });
  } catch (e) { next(e); }
});

// Historial de cortes de caja (para la pantalla de Caja). Se filtra por rango
// de fechas de apertura; el frontend pagina de 7 en 7 días.
ventasRouter.get('/caja/cortes', async (req, res, next) => {
  try {
    const { desde, hasta } = req.query as Record<string, string>;
    const abiertoEn = (desde || hasta) ? {
      gte: desde ? new Date(desde) : undefined,
      lte: hasta ? new Date(`${hasta}T23:59:59`) : undefined,
    } : undefined;
    const cortes = await prisma.corteCaja.findMany({
      where: { abiertoEn },
      include: { usuario: { select: { id: true, nombre: true } } },
      orderBy: { abiertoEn: 'desc' },
      take: 200,
    });
    // Totales reales por corte (ventas + anticipos ligados).
    const ids = cortes.map((c) => c.id);
    const pagos = await prisma.pagoVenta.findMany({ where: { venta: { corteCajaId: { in: ids } } }, select: { forma: true, monto: true, venta: { select: { corteCajaId: true } } } });
    const anticipos = await prisma.anticipoOrden.findMany({ where: { corteCajaId: { in: ids } }, select: { forma: true, monto: true, corteCajaId: true } });
    const acum = (cid: number, forma: string) =>
      r2(pagos.filter((p) => p.venta?.corteCajaId === cid && p.forma === forma).reduce((s, p) => s + Number(p.monto), 0)
        + anticipos.filter((a) => a.corteCajaId === cid && a.forma === forma).reduce((s, a) => s + Number(a.monto), 0));
    const data = cortes.map((c) => {
      const efectivo = c.cerradoEn ? Number(c.totalEfectivo) : acum(c.id, 'EFECTIVO');
      const tarjeta = c.cerradoEn ? Number(c.totalTarjeta) : acum(c.id, 'TARJETA');
      const esperadoEfectivo = r2(Number(c.fondoApertura) + efectivo + Number(c.ingresos) - Number(c.retiros));
      return { ...c, calc: { efectivo, tarjeta, esperadoEfectivo } };
    });
    res.json(data);
  } catch (e) { next(e); }
});

ventasRouter.post('/caja/abrir', requireRole('CAJERO', 'RECEPCION'), async (req, res, next) => {
  try {
    const { fondoApertura } = z.object({ fondoApertura: z.coerce.number().min(0).default(0) }).parse(req.body);
    const abierto = await corteAbierto(req.user!.id);
    if (abierto) return res.status(409).json({ error: 'Ya tienes una caja abierta' });
    const corte = await prisma.corteCaja.create({ data: { usuarioId: req.user!.id, fondoApertura } });
    res.status(201).json(corte);
  } catch (e) { next(e); }
});

ventasRouter.post('/caja/retiro', requireRole('CAJERO', 'RECEPCION'), async (req, res, next) => {
  try {
    const { monto, nota } = z.object({ monto: z.coerce.number().positive(), nota: z.string().optional() }).parse(req.body);
    const corte = await corteAbierto(req.user!.id);
    if (!corte) return res.status(409).json({ error: 'No hay caja abierta' });
    const upd = await prisma.$transaction(async (tx) => {
      await tx.movimientoCaja.create({ data: { corteCajaId: corte.id, tipo: 'RETIRO', monto, nota, usuarioId: req.user!.id } });
      return tx.corteCaja.update({ where: { id: corte.id }, data: { retiros: { increment: monto } } });
    });
    res.json(upd);
  } catch (e) { next(e); }
});

// Abono / ingreso de efectivo a la caja (lo contrario de un retiro).
ventasRouter.post('/caja/ingreso', requireRole('CAJERO', 'RECEPCION'), async (req, res, next) => {
  try {
    const { monto, nota } = z.object({ monto: z.coerce.number().positive(), nota: z.string().optional() }).parse(req.body);
    const corte = await corteAbierto(req.user!.id);
    if (!corte) return res.status(409).json({ error: 'No hay caja abierta' });
    const upd = await prisma.$transaction(async (tx) => {
      await tx.movimientoCaja.create({ data: { corteCajaId: corte.id, tipo: 'INGRESO', monto, nota, usuarioId: req.user!.id } });
      return tx.corteCaja.update({ where: { id: corte.id }, data: { ingresos: { increment: monto } } });
    });
    res.json(upd);
  } catch (e) { next(e); }
});

// Desglose de un corte: las órdenes/ventas/movimientos individuales que
// componen cada concepto del cálculo de caja.
ventasRouter.get('/caja/:id/desglose', async (req, res, next) => {
  try {
    const corteId = Number(req.params.id);
    const corte = await prisma.corteCaja.findUnique({ where: { id: corteId } });
    if (!corte) return res.status(404).json({ error: 'Corte no encontrado' });

    const pagos = await prisma.pagoVenta.findMany({
      where: { venta: { corteCajaId: corteId } },
      select: { monto: true, forma: true, fecha: true, venta: { select: { id: true, folio: true, tipo: true, total: true, cliente: { select: { nombre: true } } } } },
      orderBy: { fecha: 'asc' },
    });
    const anticiposRaw = await prisma.anticipoOrden.findMany({
      where: { corteCajaId: corteId },
      select: { monto: true, forma: true, creadoEn: true, orden: { select: { id: true, folio: true, cliente: { select: { nombre: true } } } } },
      orderBy: { creadoEn: 'asc' },
    });
    const movs = await prisma.movimientoCaja.findMany({
      where: { corteCajaId: corteId },
      select: { id: true, tipo: true, monto: true, nota: true, creadoEn: true, usuario: { select: { nombre: true } } },
      orderBy: { creadoEn: 'asc' },
    });

    const ventaItems = (forma: string) => pagos.filter((p) => p.forma === forma).map((p) => ({
      kind: 'venta', id: p.venta?.id, folio: p.venta?.folio, cliente: p.venta?.cliente?.nombre ?? 'Mostrador',
      monto: Number(p.monto), fecha: p.fecha,
    }));
    const efectivo = ventaItems('EFECTIVO');
    const tarjeta = ventaItems('TARJETA');
    const transferencia = ventaItems('TRANSFERENCIA');
    const anticipos = anticiposRaw.map((a) => ({
      kind: 'orden', id: a.orden?.id, folio: a.orden?.folio, cliente: a.orden?.cliente?.nombre ?? '—',
      monto: Number(a.monto), forma: a.forma, fecha: a.creadoEn,
    }));
    const abonos = movs.filter((m) => m.tipo === 'INGRESO').map((m) => ({ kind: 'movimiento', id: m.id, monto: Number(m.monto), nota: m.nota, usuario: m.usuario?.nombre ?? '—', fecha: m.creadoEn }));
    const retiros = movs.filter((m) => m.tipo === 'RETIRO').map((m) => ({ kind: 'movimiento', id: m.id, monto: Number(m.monto), nota: m.nota, usuario: m.usuario?.nombre ?? '—', fecha: m.creadoEn }));
    const sum = (arr: { monto: number }[]) => r2(arr.reduce((s, x) => s + x.monto, 0));

    const totEfectivo = sum(efectivo);
    const totAntEfectivo = r2(anticipos.filter((a) => a.forma === 'EFECTIVO').reduce((s, a) => s + a.monto, 0));
    const totales = {
      fondo: Number(corte.fondoApertura),
      efectivo: totEfectivo,
      tarjeta: sum(tarjeta),
      transferencia: sum(transferencia),
      anticipos: sum(anticipos),
      anticiposEfectivo: totAntEfectivo,
      abonos: sum(abonos),
      retiros: sum(retiros),
      esperadoEfectivo: r2(Number(corte.fondoApertura) + totEfectivo + totAntEfectivo + Number(corte.ingresos) - Number(corte.retiros)),
    };
    res.json({ efectivo, tarjeta, transferencia, anticipos, abonos, retiros, totales });
  } catch (e) { next(e); }
});

ventasRouter.post('/caja/cerrar', requireRole('CAJERO', 'RECEPCION'), async (req, res, next) => {
  try {
    const { arqueo } = z.object({ arqueo: z.coerce.number().min(0) }).parse(req.body);
    const corte = await corteAbierto(req.user!.id);
    if (!corte) return res.status(409).json({ error: 'No hay caja abierta' });
    // Totales reales por forma de pago de las ventas ligadas al corte,
    // mas los anticipos de ordenes recibidos durante este corte.
    const pagos = await prisma.pagoVenta.findMany({ where: { venta: { corteCajaId: corte.id } } });
    const anticipos = await prisma.anticipoOrden.findMany({ where: { corteCajaId: corte.id } });
    const sum = (arr: { forma: string; monto: any }[], forma: string) =>
      arr.filter((p) => p.forma === forma).reduce((s, p) => s + Number(p.monto), 0);
    const totalEfectivo = r2(sum(pagos, 'EFECTIVO') + sum(anticipos, 'EFECTIVO'));
    const totalTarjeta = r2(sum(pagos, 'TARJETA') + sum(anticipos, 'TARJETA'));
    const esperadoEfectivo = r2(Number(corte.fondoApertura) + totalEfectivo + Number(corte.ingresos) - Number(corte.retiros));
    const diferencia = r2(arqueo - esperadoEfectivo);
    const cerrado = await prisma.corteCaja.update({
      where: { id: corte.id },
      data: { totalEfectivo, totalTarjeta, arqueo, diferencia, cerradoEn: new Date() },
    });
    res.json({ corte: cerrado, esperadoEfectivo });
  } catch (e) { next(e); }
});

// ------------------------------------------------------------------
// VENTAS
// ------------------------------------------------------------------

const itemSchema = z.object({
  productoId: z.coerce.number(),
  descripcion: z.string().optional(),
  cantidad: z.coerce.number().positive(),
  precioUnit: z.coerce.number().min(0),
  descuento: z.coerce.number().min(0).optional(),
  tasaIva: z.coerce.number().min(0).optional(),
});

const ventaSchema = z.object({
  tipo: z.enum(['TICKET', 'FACTURA', 'COTIZACION', 'APARTADO']).default('TICKET'),
  clienteId: z.coerce.number().optional(),
  // "Requiere factura": agrega/desglosa IVA (en físicos ya va incluido).
  requiereFactura: z.boolean().optional(),
  cobrarIva: z.boolean().optional(), // alias retrocompatible
  items: z.array(itemSchema).min(1),
  pagos: z.array(z.object({
    forma: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'CREDITO', 'MIXTO']),
    monto: z.coerce.number().positive(),
    refPago: z.string().optional(),
  })).default([]),
});

ventasRouter.post('/', async (req, res, next) => {
  try {
    const body = ventaSchema.parse(req.body);

    const productos = await prisma.producto.findMany({ where: { id: { in: body.items.map((i) => i.productoId) } } });
    const mapProd = new Map(productos.map((p) => [p.id, p]));
    const requiereFactura = body.requiereFactura ?? body.cobrarIva ?? false;
    // Físicos (consumible/refacción/equipo): el precio YA incluye IVA; en factura
    // se desglosa sin cambiar el total. Servicios: precio neto, IVA solo en factura.
    let subtotal = 0, impuestos = 0;
    const items = body.items.map((it) => {
      const p = mapProd.get(it.productoId);
      if (!p) throw new Error(`Producto ${it.productoId} no existe`);
      const esServicio = p.tipo === 'SERVICIO';
      const tasa = it.tasaIva ?? Number(p.tasaIva) ?? 16;
      const bruto = r2(it.cantidad * it.precioUnit - (it.descuento ?? 0));
      let base: number, ivaM: number, importe: number;
      if (!esServicio) {
        if (requiereFactura) { base = r2(bruto / (1 + tasa / 100)); ivaM = r2(bruto - base); } else { base = bruto; ivaM = 0; }
        importe = bruto;
      } else {
        base = bruto; ivaM = requiereFactura ? r2(bruto * tasa / 100) : 0; importe = r2(base + ivaM);
      }
      subtotal += base; impuestos += ivaM;
      return { ...it, tasaIva: requiereFactura ? tasa : 0, importe };
    });
    subtotal = r2(subtotal); impuestos = r2(impuestos);
    const totales = { subtotal, impuestos, total: r2(subtotal + impuestos) };
    const pagado = r2(body.pagos.reduce((s, p) => s + p.monto, 0));

    // Reglas de pago por tipo de venta.
    const afectaStock = body.tipo === 'TICKET' || body.tipo === 'FACTURA';
    const esApartado = body.tipo === 'APARTADO';
    const esCotizacion = body.tipo === 'COTIZACION';
    if (afectaStock) {
      const soloCredito = body.pagos.length === 1 && body.pagos[0].forma === 'CREDITO';
      if (!soloCredito && pagado < totales.total) {
        return res.status(400).json({ error: `El pago (${pagado}) no cubre el total (${totales.total})` });
      }
    }

    const corte = await corteAbierto(req.user!.id);
    // Para cobrar en efectivo la caja debe estar abierta; con otra forma se permite.
    if (afectaStock && requiereCajaAbierta(body.pagos.map((p) => p.forma)) && !corte) {
      return res.status(409).json({ error: CAJA_CERRADA_EFECTIVO });
    }
    const prefijo = { TICKET: 'TK-', FACTURA: 'FA-', COTIZACION: 'COT-', APARTADO: 'AP-' }[body.tipo];
    const folio = await siguienteFolio('VENTA', prefijo);

    const venta = await prisma.$transaction(async (tx) => {
      const v = await tx.venta.create({
        data: {
          folio,
          tipo: body.tipo,
          clienteId: body.clienteId,
          cajeroId: req.user!.id,
          corteCajaId: corte?.id,
          subtotal: totales.subtotal,
          impuestos: totales.impuestos,
          total: totales.total,
          detalles: {
            create: items.map((it: any) => ({
              productoId: it.productoId,
              descripcion: it.descripcion ?? mapProd.get(it.productoId)!.nombre,
              cantidad: it.cantidad,
              precioUnit: it.precioUnit,
              descuento: it.descuento ?? 0,
              tasaIva: it.tasaIva,
              importe: it.importe,
            })),
          },
          pagos: { create: body.pagos.map((p) => ({ forma: p.forma, monto: p.monto, refPago: p.refPago })) },
        },
        include: { detalles: true, pagos: true },
      });

      // Movimientos de inventario.
      if (afectaStock || esApartado) {
        for (const it of items as any[]) {
          await aplicarMovimiento(tx, {
            productoId: it.productoId,
            tipo: esApartado ? 'APARTADO' : 'SALIDA',
            cantidad: it.cantidad,
            motivo: `Venta ${folio}`,
            refTipo: 'VENTA',
            refId: String(v.id),
            usuarioId: req.user!.id,
          });
        }
      }

      // Venta a credito: incrementa el saldo del cliente.
      if (body.clienteId) {
        const saldoCredito = r2(totales.total - pagado);
        if (saldoCredito > 0 && !esCotizacion) {
          await tx.cliente.update({ where: { id: body.clienteId }, data: { saldo: { increment: saldoCredito } } });
        }
      }
      return v;
    });

    res.status(201).json(venta);
  } catch (e) { next(e); }
});

ventasRouter.get('/', async (req, res, next) => {
  try {
    const { tipo, clienteId, cajeroId, desde, hasta, folio } = req.query as Record<string, string>;
    const creadoEn = (desde || hasta) ? {
      gte: desde ? new Date(desde) : undefined,
      lte: hasta ? new Date(`${hasta}T23:59:59`) : undefined,
    } : undefined;
    const ventas = await prisma.venta.findMany({
      where: {
        tipo: tipo ? (tipo as any) : undefined,
        clienteId: clienteId ? Number(clienteId) : undefined,
        cajeroId: cajeroId ? Number(cajeroId) : undefined,
        folio: folio ? { contains: folio, mode: 'insensitive' } : undefined,
        creadoEn,
      },
      include: { cliente: { select: { nombre: true } }, cajero: { select: { id: true, nombre: true } } },
      orderBy: { creadoEn: 'desc' },
      take: 300,
    });
    res.json(ventas);
  } catch (e) { next(e); }
});

ventasRouter.get('/:id', async (req, res, next) => {
  try {
    const venta = await prisma.venta.findUnique({
      where: { id: Number(req.params.id) },
      include: { detalles: { include: { producto: true } }, pagos: true, cliente: true, cajero: { select: { nombre: true } } },
    });
    if (!venta) return res.status(404).json({ error: 'Venta no encontrada' });
    res.json(venta);
  } catch (e) { next(e); }
});

// Abono / anticipo a un apartado o cotizacion.
ventasRouter.post('/:id/pago', async (req, res, next) => {
  try {
    const { forma, monto, refPago } = z.object({
      forma: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'CREDITO', 'MIXTO']),
      monto: z.coerce.number().positive(),
      refPago: z.string().optional(),
    }).parse(req.body);
    const pago = await prisma.pagoVenta.create({ data: { ventaId: Number(req.params.id), forma, monto, refPago } });
    res.status(201).json(pago);
  } catch (e) { next(e); }
});

// Cobro de una orden de trabajo terminada -> genera una venta ligada,
// desglosando cada refaccion como partida + la mano de obra / diagnostico.
ventasRouter.post('/orden/:ordenId', async (req, res, next) => {
  try {
    const ordenId = Number(req.params.ordenId);
    const orden = await prisma.ordenTrabajo.findUnique({
      where: { id: ordenId },
      include: { venta: true, consumos: { include: { producto: true } }, cliente: true, equipo: true },
    });
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });
    if (orden.venta) return res.status(409).json({ error: 'La orden ya tiene una venta' });

    const body = z.object({
      forma: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'CREDITO', 'MIXTO']).default('EFECTIVO'),
      monto: z.coerce.number().min(0).optional(),
      refPago: z.string().optional(),
      // "Requiere factura": solo entonces se desglosa/agrega IVA a los servicios.
      requiereFactura: z.boolean().optional(),
      cobrarIva: z.boolean().optional(), // alias retrocompatible
    }).parse(req.body);
    const { forma, monto, refPago } = body;
    const requiereFactura = body.requiereFactura ?? body.cobrarIva ?? false;

    // Reglas de IVA:
    //  - Refacciones / consumibles / equipo: el precio YA incluye IVA. En factura
    //    se desglosa (base + IVA) sin cambiar el total; en ticket va incluido.
    //  - Servicios y mano de obra (cotización / diagnóstico): precio NETO. El IVA
    //    se suma SOLO cuando se requiere factura.
    const detalles: any[] = [];
    let subtotal = 0, impuestos = 0;
    const addLinea = (productoId: number, descripcion: string, cantidad: number, precioUnit: number, tasa: number, incluyeIva: boolean) => {
      const bruto = cantidad * precioUnit;
      let base: number, ivaM: number, importe: number;
      if (incluyeIva) {
        if (requiereFactura) { base = r2(bruto / (1 + tasa / 100)); ivaM = r2(bruto - base); } else { base = r2(bruto); ivaM = 0; }
        importe = r2(bruto);
      } else {
        base = r2(bruto); ivaM = requiereFactura ? r2(bruto * tasa / 100) : 0; importe = r2(base + ivaM);
      }
      subtotal += base; impuestos += ivaM;
      detalles.push({ productoId, descripcion, cantidad, precioUnit, tasaIva: requiereFactura ? tasa : 0, importe });
    };
    for (const c of orden.consumos) {
      const esServicio = c.producto.tipo === 'SERVICIO';
      addLinea(c.productoId, c.producto.nombre, Number(c.cantidad), Number(c.precioUnit), Number(c.producto.tasaIva) || 16, !esServicio);
    }
    const servId = await servicioReparacionId();
    const labor = Number(orden.cotizacionTotal);
    const diag = Number(orden.costoDiagnostico);
    if (labor > 0) addLinea(servId, `Mano de obra y servicio (orden ${orden.folio})`, 1, labor, 16, false);
    else if (diag > 0) addLinea(servId, `Diagnostico (orden ${orden.folio})`, 1, diag, 16, false);
    subtotal = r2(subtotal); impuestos = r2(impuestos);
    const total = r2(subtotal + impuestos);
    if (total <= 0) return res.status(400).json({ error: 'No hay importe a cobrar: captura la cotizacion o consume refacciones.' });

    // El anticipo dejado en recepcion ya se reporto en su corte; aqui solo se
    // cobra el saldo. El saldo no puede ser negativo.
    const anticipo = r2(Math.min(Number(orden.anticipo) || 0, total));
    const saldo = r2(total - anticipo);
    const aCobrar = monto != null ? r2(monto) : saldo;

    const corte = await corteAbierto(req.user!.id);
    // El cobro del saldo en efectivo exige caja abierta; con otra forma se permite.
    if (aCobrar > 0 && requiereCajaAbierta([forma]) && !corte) {
      return res.status(409).json({ error: CAJA_CERRADA_EFECTIVO });
    }
    const folio = await siguienteFolio('VENTA', requiereFactura ? 'FA-' : 'TK-');
    const venta = await prisma.venta.create({
      data: {
        folio, tipo: requiereFactura ? 'FACTURA' : 'TICKET', clienteId: orden.clienteId, cajeroId: req.user!.id, corteCajaId: corte?.id,
        ordenTrabajoId: ordenId, subtotal, impuestos, total,
        detalles: { create: detalles },
        pagos: { create: aCobrar > 0 ? [{ forma, monto: aCobrar, refPago }] : [] },
      },
      include: { detalles: true, pagos: true },
    });
    await notificar({ evento: 'ticket', orden, venta });
    res.status(201).json({ ...venta, anticipoAplicado: anticipo, saldoCobrado: aCobrar });
  } catch (e) { next(e); }
});

// Devolucion / nota de credito ligada a una venta original.
//  - modo STOCK: reingresa el inventario de las partidas.
//  - modo SALDO: genera saldo a favor del cliente (abona a su estado de cuenta),
//    para aplicarlo a un servicio o descontar lo que debe; no mueve inventario.
ventasRouter.post('/:id/devolucion', requireRole('CAJERO', 'ADMINISTRADOR'), async (req, res, next) => {
  try {
    const origenId = Number(req.params.id);
    const { motivo, modo } = z.object({
      motivo: z.string().optional(),
      modo: z.enum(['STOCK', 'SALDO']).default('STOCK'),
    }).parse(req.body);
    const origen = await prisma.venta.findUnique({ where: { id: origenId }, include: { detalles: true } });
    if (!origen) return res.status(404).json({ error: 'Venta no encontrada' });
    if (modo === 'SALDO' && !origen.clienteId) {
      return res.status(400).json({ error: 'La venta no tiene cliente: no se puede abonar a saldo. Usa devolución a stock.' });
    }

    const folio = await siguienteFolio('VENTA', 'NC-');
    const nota = await prisma.$transaction(async (tx) => {
      const nc = await tx.venta.create({
        data: {
          folio, tipo: 'NOTA_CREDITO', clienteId: origen.clienteId, cajeroId: req.user!.id,
          ventaOrigenId: origenId, motivo: motivo ?? (modo === 'SALDO' ? 'Nota de crédito a saldo del cliente' : 'Devolución a stock'),
          subtotal: r2(-Number(origen.subtotal)), impuestos: r2(-Number(origen.impuestos)), total: r2(-Number(origen.total)),
          detalles: { create: origen.detalles.map((d) => ({
            productoId: d.productoId, descripcion: `Devolucion: ${d.descripcion}`,
            cantidad: d.cantidad, precioUnit: d.precioUnit, descuento: d.descuento, tasaIva: d.tasaIva,
            importe: r2(-Number(d.importe)),
          })) },
        },
        include: { detalles: true },
      });
      if (modo === 'STOCK') {
        for (const d of origen.detalles) {
          await aplicarMovimiento(tx, {
            productoId: d.productoId, tipo: 'ENTRADA', cantidad: Number(d.cantidad),
            motivo: `Devolucion ${folio}`, refTipo: 'VENTA', refId: String(nc.id), usuarioId: req.user!.id,
          });
        }
      } else {
        // Abona a favor del cliente: disminuye su saldo (lo que debe).
        await tx.cliente.update({ where: { id: origen.clienteId! }, data: { saldo: { decrement: r2(Number(origen.total)) } } });
      }
      return nc;
    });
    res.status(201).json({ ...nota, modo });
  } catch (e) { next(e); }
});

// Timbrado CFDI 4.0 (requiere PAC configurado).
ventasRouter.post('/:id/timbrar', async (_req, res) => {
  if (!process.env.PAC_URL) {
    return res.status(501).json({ error: 'Timbrado CFDI pendiente: configura el PAC (PAC_URL/PAC_USER/PAC_PASS) y los certificados de sello digital.' });
  }
  // TODO: integrar con el PAC y guardar cfdiUuid.
  res.status(501).json({ error: 'Integracion con PAC por implementar' });
});

// Producto "servicio de reparacion" usado al cobrar ordenes.
async function servicioReparacionId(): Promise<number> {
  const existente = await prisma.producto.findUnique({ where: { sku: 'SERV-REP' } });
  if (existente) return existente.id;
  const creado = await prisma.producto.create({
    data: { sku: 'SERV-REP', nombre: 'Servicio de reparacion', tipo: 'SERVICIO', controlStock: false, tasaIva: 16 },
  });
  return creado.id;
}

export default ventasRouter;
