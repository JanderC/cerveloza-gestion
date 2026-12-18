import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-toastify';
import { useNavigate } from 'react-router-dom';
import { FiSearch, FiUserPlus, FiX, FiCheck, FiPrinter, FiArrowLeft, FiShoppingBag, FiLogIn } from 'react-icons/fi';
import api from '../api/axios';
import ReciboImprimible from '../components/ReciboImprimible';
import EncabezadoPagina, { PildoraEstado, Segmentado } from '../components/EncabezadoPagina';
import { imprimirDocumento } from '../utils/imprimir';
import { metodosParaMoneda, metodoPorDefecto } from '../utils/metodosPago';
import {
  MONEDAS, etiquetaMoneda, formatearMonto, BILLETES_RAPIDOS, desgloseVuelto
} from '../utils/formatoMoneda';
import '../styles/ventas.css';

const PRODUCTOS_VISIBLES = 60;
const MOVIMIENTOS_POR_PAGINA = 10;
const TOLERANCIA = 0.009; // por debajo de esto no hay vuelto ni faltante (redondeos)

const OPCIONES_MONEDA = MONEDAS.map((m) => ({ valor: m, etiqueta: etiquetaMoneda(m) }));

function esEfectivo(metodo) {
  return !!metodo && (metodo.es_efectivo || /efectivo/i.test(metodo.nombre));
}

function requiereReferencia(metodo) {
  return !!metodo && /transfer|nequi|pago.?m[oó]vil|zelle|binance/i.test(metodo.nombre);
}

function redondear2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function horaCorta(fecha) {
  return new Date(fecha).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function Ventas() {
  const navigate = useNavigate();

  // ===== Datos =====
  const [productos, setProductos] = useState([]);
  const [tasa, setTasa] = useState(null);
  const [metodosPago, setMetodosPago] = useState([]);
  const [ventasBloque, setVentasBloque] = useState([]);
  const [bloque, setBloque] = useState(null);
  const [sesionCaja, setSesionCaja] = useState(null);
  const [resumenCaja, setResumenCaja] = useState(null);
  const [movimientosCaja, setMovimientosCaja] = useState([]);
  const [cargandoInicial, setCargandoInicial] = useState(true);

  // ===== Venta en curso =====
  const [pestana, setPestana] = useState('vender');
  const [etapa, setEtapa] = useState('vender'); // 'vender' | 'cobrar' | 'listo'
  const [monedaVenta, setMonedaVenta] = useState(() => localStorage.getItem('cerveloza_moneda_venta') || 'USD');
  const [busqueda, setBusqueda] = useState('');
  const [categoria, setCategoria] = useState('Todas');
  const [carrito, setCarrito] = useState([]);
  const [pagos, setPagos] = useState([]);
  const [clienteSeleccionado, setClienteSeleccionado] = useState(null);
  const [mostrarFiado, setMostrarFiado] = useState(false);
  const [busquedaCliente, setBusquedaCliente] = useState('');
  const [resultadosClientes, setResultadosClientes] = useState([]);
  const [creandoCliente, setCreandoCliente] = useState(false);
  const [procesando, setProcesando] = useState(false);
  const [resultadoVenta, setResultadoVenta] = useState(null);
  const [ultimoRecibo, setUltimoRecibo] = useState(null);

  // ===== Movimientos y cuadre =====
  const [busquedaMovimientos, setBusquedaMovimientos] = useState('');
  const [paginaMovimientos, setPaginaMovimientos] = useState(1);
  const [ventaSeleccionada, setVentaSeleccionada] = useState(null);
  const [conteoCaja, setConteoCaja] = useState({ USD: '', COP: '', VES: '' });
  const [modalMovimiento, setModalMovimiento] = useState(null); // 'egreso' | 'ingreso' | null

  const buscadorRef = useRef(null);
  const ticketRef = useRef(null);

  useEffect(() => {
    cargarDatosIniciales();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function cargarDatosIniciales() {
    try {
      const [respProductos, respTasa, respMetodos, respCaja, respBloque] = await Promise.all([
        api.get('/productos'),
        api.get('/tasas/actual'),
        api.get('/metodos-pago'),
        api.get('/caja/abierta').catch(() => ({ data: null })),
        api.get('/bloques/actual').catch(() => ({ data: null }))
      ]);
      setProductos(respProductos.data);
      setTasa(respTasa.data);
      setMetodosPago(respMetodos.data);
      setBloque(respBloque.data || null);
      setSesionCaja(respCaja.data || null);

      // Las ventas no se filtran por fecha: son las del bloque abierto, dure lo que dure
      if (respBloque.data?.id) {
        const respVentas = await api.get(`/bloques/${respBloque.data.id}/ventas`);
        setVentasBloque(respVentas.data);
      } else {
        setVentasBloque([]);
      }

      if (respCaja.data?.id) {
        cargarResumenCaja(respCaja.data.id);
        cargarMovimientosCaja(respCaja.data.id);
      } else {
        setResumenCaja(null);
        setMovimientosCaja([]);
      }
    } catch (error) {
      toast.error('No se pudo cargar productos, tasa o métodos de pago.');
    } finally {
      setCargandoInicial(false);
    }
  }

  // Resumen en vivo del turno (ventas en efectivo, ingresos/egresos, abonos) para el cuadre
  async function cargarResumenCaja(id) {
    try {
      const respuesta = await api.get(`/caja/${id}/resumen`);
      setResumenCaja(respuesta.data);
    } catch (error) {
      // silencioso: no debe frenar las ventas
    }
  }

  // Retiros, ingresos y abonos del turno, con su concepto, para el feed de movimientos
  async function cargarMovimientosCaja(id) {
    try {
      const respuesta = await api.get(`/caja/${id}/movimientos-dia`);
      setMovimientosCaja(respuesta.data.filter((ev) => ['ingreso', 'egreso', 'abono'].includes(ev.tipo)));
    } catch (error) {
      // silencioso
    }
  }

  // ===== Conversión (misma lógica que el backend usa con la tasa vigente) =====
  function convertirAUSD(monto, moneda) {
    if (!tasa || !monto) return 0;
    if (moneda === 'USD') return Number(monto);
    if (moneda === 'COP') return Number(monto) / Number(tasa.usd_cop);
    if (moneda === 'VES') {
      const usdVes = tasa.ves_cop_manual ? Number(tasa.usd_cop) / Number(tasa.ves_cop) : Number(tasa.usd_ves);
      return Number(monto) / usdVes;
    }
    return 0;
  }

  function convertirDesdeUSD(montoUSD, moneda) {
    if (!tasa) return montoUSD;
    if (moneda === 'USD') return montoUSD;
    if (moneda === 'COP') return montoUSD * Number(tasa.usd_cop);
    if (moneda === 'VES') {
      const usdVes = tasa.ves_cop_manual ? Number(tasa.usd_cop) / Number(tasa.ves_cop) : Number(tasa.usd_ves);
      return montoUSD * usdVes;
    }
    return montoUSD;
  }

  function convertir(monto, de, a) {
    if (de === a) return Number(monto) || 0;
    return convertirDesdeUSD(convertirAUSD(monto, de), a);
  }

  // Precio en la moneda de venta: la misma regla que precioEfectivoEnMoneda del backend
  // (precio base, precio fijo manual, o cruce directo COP <-> Bs), así el total coincide al centavo
  function precioEnMonedaVenta(producto) {
    if (monedaVenta === producto.moneda_base) return Number(producto.precio_venta);
    const manualDestino = producto[`precio_manual_${monedaVenta.toLowerCase()}`];
    if (manualDestino != null) return Number(manualDestino);
    if (monedaVenta === 'VES' && producto.precio_manual_cop != null) return convertir(producto.precio_manual_cop, 'COP', 'VES');
    if (monedaVenta === 'COP' && producto.precio_manual_ves != null) return convertir(producto.precio_manual_ves, 'VES', 'COP');
    return convertir(producto.precio_venta, producto.moneda_base, monedaVenta);
  }

  // ===== Catálogo =====
  const productosActivos = useMemo(() => productos.filter((p) => p.activo !== false), [productos]);

  const categorias = useMemo(() => {
    const set = new Set(productosActivos.map((p) => p.categoria).filter(Boolean));
    return ['Todas', ...[...set].sort((a, b) => a.localeCompare(b))];
  }, [productosActivos]);

  const productosFiltrados = useMemo(() => {
    const termino = busqueda.trim().toLowerCase();
    return productosActivos.filter((p) => {
      if (categoria !== 'Todas' && p.categoria !== categoria) return false;
      if (!termino) return true;
      return p.nombre.toLowerCase().includes(termino) || (p.codigo || '').toLowerCase().includes(termino);
    });
  }, [productosActivos, busqueda, categoria]);

  function cantidadEnCarrito(id) {
    return carrito.find((item) => item.producto.id === id)?.cantidad || 0;
  }

  function agregarAlCarrito(producto) {
    if (etapa === 'listo') {
      setEtapa('vender');
      setResultadoVenta(null);
    }
    if (cantidadEnCarrito(producto.id) >= producto.stock) {
      toast.error(producto.stock <= 0 ? `Sin stock de ${producto.nombre}` : `Solo hay ${producto.stock} de ${producto.nombre}`);
      return;
    }
    setCarrito((prev) => {
      const existente = prev.find((item) => item.producto.id === producto.id);
      if (existente) {
        return prev.map((item) => (item.producto.id === producto.id ? { ...item, cantidad: item.cantidad + 1 } : item));
      }
      return [...prev, { producto, cantidad: 1 }];
    });
    if (etapa === 'cobrar') setEtapa('vender');
  }

  function cambiarCantidad(productoId, delta) {
    setCarrito((prev) =>
      prev
        .map((item) => {
          if (item.producto.id !== productoId) return item;
          const nueva = item.cantidad + delta;
          if (nueva > item.producto.stock) {
            toast.error(`Solo hay ${item.producto.stock} de ${item.producto.nombre}`);
            return item;
          }
          return { ...item, cantidad: nueva };
        })
        .filter((item) => item.cantidad > 0)
    );
  }

  function agregarDesdeBuscador() {
    const termino = busqueda.trim().toLowerCase();
    if (!termino) return;
    // Un lector de código escribe el código exacto + Enter
    const exacto = productosActivos.find((p) => (p.codigo || '').toLowerCase() === termino);
    const candidato = exacto || productosFiltrados.find((p) => p.stock > cantidadEnCarrito(p.id));
    if (!candidato) {
      toast.error('No hay productos disponibles con esa búsqueda');
      return;
    }
    agregarAlCarrito(candidato);
    setBusqueda('');
  }

  // ===== Totales =====
  // Igual que el backend: cada subtotal se redondea a 2 decimales y se suman
  const total = redondear2(carrito.reduce((acc, item) => acc + redondear2(precioEnMonedaVenta(item.producto) * item.cantidad), 0));
  const unidades = carrito.reduce((acc, item) => acc + item.cantidad, 0);

  const recibido = pagos.reduce((acc, p) => acc + convertir(p.monto, p.moneda, monedaVenta), 0);
  const diferencia = redondear2(recibido - total);
  const faltante = diferencia < -TOLERANCIA ? -diferencia : 0;
  const vuelto = diferencia > TOLERANCIA ? diferencia : 0;

  function metodoDe(pago) {
    return metodosPago.find((m) => m.id === Number(pago.metodo_pago_id));
  }

  // Lo que falta cubrir sin contar la línea indicada, expresado en la moneda de esa línea
  function restanteParaLinea(index, moneda) {
    const otros = pagos.reduce((acc, p, i) => (i === index ? acc : acc + convertir(p.monto, p.moneda, monedaVenta)), 0);
    const restante = Math.max(0, total - otros);
    return redondear2(convertir(restante, monedaVenta, moneda));
  }

  function nuevaLineaPago(moneda, index, lista) {
    const metodo_pago_id = metodoPorDefecto(metodosPago, moneda);
    const metodo = metodosPago.find((m) => m.id === Number(metodo_pago_id));
    // En tarjeta / transferencia el monto suele ser exacto; en efectivo se arma con los billetes
    const otros = (lista || []).reduce((acc, p, i) => (i === index ? acc : acc + convertir(p.monto, p.moneda, monedaVenta)), 0);
    const restante = redondear2(convertir(Math.max(0, total - otros), monedaVenta, moneda));
    return {
      moneda,
      metodo_pago_id,
      monto: !esEfectivo(metodo) && restante > 0 ? String(restante) : '',
      referencia: ''
    };
  }

  function iniciarCobro() {
    if (carrito.length === 0) return;
    setPagos([nuevaLineaPago(monedaVenta, 0, [])]);
    setClienteSeleccionado(null);
    setMostrarFiado(false);
    setEtapa('cobrar');
    // En el celular el ticket queda debajo del catálogo: se lleva la vista al cobro
    if (window.innerWidth <= 900) {
      setTimeout(() => ticketRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    }
  }

  function actualizarPago(index, cambios) {
    setPagos((prev) => prev.map((p, i) => (i === index ? { ...p, ...cambios } : p)));
  }

  function cambiarMonedaPago(index, moneda) {
    setPagos((prev) => prev.map((p, i) => (i === index ? nuevaLineaPago(moneda, i, prev) : p)));
  }

  function cambiarMetodoPago(index, metodoId) {
    const metodo = metodosPago.find((m) => m.id === Number(metodoId));
    setPagos((prev) =>
      prev.map((p, i) => {
        if (i !== index) return p;
        const monto = !esEfectivo(metodo) && !p.monto ? String(restanteParaLinea(i, p.moneda) || '') : p.monto;
        return { ...p, metodo_pago_id: metodoId, monto };
      })
    );
  }

  function sumarBillete(index, valor) {
    setPagos((prev) => prev.map((p, i) => (i === index ? { ...p, monto: String(redondear2((Number(p.monto) || 0) + valor)) } : p)));
  }

  function montoExacto(index) {
    const p = pagos[index];
    actualizarPago(index, { monto: String(restanteParaLinea(index, p.moneda)) });
  }

  function agregarLineaPago() {
    setPagos((prev) => [...prev, nuevaLineaPago(monedaVenta, prev.length, prev)]);
  }

  function quitarLineaPago(index) {
    setPagos((prev) => prev.filter((_, i) => i !== index));
  }

  function cambiarMonedaVenta(nueva) {
    setMonedaVenta(nueva);
    localStorage.setItem('cerveloza_moneda_venta', nueva);
    if (etapa === 'cobrar') {
      setPagos([]);
      setEtapa('vender');
    }
  }

  // ===== Fiado =====
  async function buscarClientesEnVivo(texto) {
    setBusquedaCliente(texto);
    if (!texto.trim()) {
      setResultadosClientes([]);
      return;
    }
    try {
      const respuesta = await api.get('/clientes/buscar', { params: { q: texto } });
      setResultadosClientes(respuesta.data);
    } catch (error) {
      // silencioso
    }
  }

  function elegirCliente(cliente) {
    setClienteSeleccionado(cliente);
    setMostrarFiado(false);
    setBusquedaCliente('');
    setResultadosClientes([]);
  }

  async function crearYElegirCliente() {
    if (!busquedaCliente.trim()) return;
    setCreandoCliente(true);
    try {
      const respuesta = await api.post('/clientes', { nombre: busquedaCliente.trim() });
      elegirCliente(respuesta.data);
      toast.success('Cliente creado');
    } catch (error) {
      toast.error('No se pudo crear el cliente');
    } finally {
      setCreandoCliente(false);
    }
  }

  // ===== Registrar =====
  const puedeRegistrar = carrito.length > 0 && !procesando && (faltante === 0 || !!clienteSeleccionado);

  async function registrarVenta() {
    if (!puedeRegistrar) return;
    setProcesando(true);
    const pagosValidos = pagos.filter((p) => p.monto && Number(p.monto) > 0);
    try {
      const respuesta = await api.post('/ventas', {
        productos: carrito.map((item) => ({ producto_id: item.producto.id, cantidad: item.cantidad })),
        pagos: pagosValidos.map((p) => ({
          moneda: p.moneda,
          metodo_pago_id: Number(p.metodo_pago_id),
          monto: Number(p.monto),
          referencia: p.referencia || null
        })),
        cliente_id: clienteSeleccionado?.id || null,
        sesion_caja_id: sesionCaja?.id || null,
        moneda_venta: monedaVenta
      });

      const data = respuesta.data;
      setUltimoRecibo({
        numeroVenta: data.venta.numero_venta,
        fecha: data.venta.fecha || new Date(),
        cajero: JSON.parse(localStorage.getItem('cerveloza_usuario') || '{}').nombre || '',
        cliente: clienteSeleccionado?.nombre || null,
        esFiado: !!data.es_fiado,
        monedaVenta: etiquetaMoneda(monedaVenta),
        totalMonedaVenta: total,
        items: carrito.map((item) => ({
          nombre: item.producto.nombre,
          cantidad: item.cantidad,
          precioUnitario: precioEnMonedaVenta(item.producto),
          subtotal: precioEnMonedaVenta(item.producto) * item.cantidad
        })),
        pagos: pagosValidos.map((p) => ({
          metodo: metodoDe(p)?.nombre || 'Pago',
          moneda: etiquetaMoneda(p.moneda),
          monto: Number(p.monto)
        })),
        vuelto: data.vuelto_monto ? { moneda: etiquetaMoneda(data.vuelto_moneda), monto: Number(data.vuelto_monto) } : null
      });

      setResultadoVenta({
        folio: data.venta.numero_venta,
        total,
        moneda: monedaVenta,
        vueltoMonto: Number(data.vuelto_monto) || 0,
        vueltoMoneda: data.vuelto_moneda || monedaVenta,
        esFiado: !!data.es_fiado,
        saldoFiado: Number(data.saldo_fiado) || 0,
        cliente: clienteSeleccionado?.nombre || null
      });

      setEtapa('listo');
      setCarrito([]);
      setPagos([]);
      setClienteSeleccionado(null);
      setMostrarFiado(false);
      cargarDatosIniciales();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Error al registrar la venta');
    } finally {
      setProcesando(false);
    }
  }

  function nuevaVenta() {
    setEtapa('vender');
    setResultadoVenta(null);
    setPestana('vender');
    setTimeout(() => buscadorRef.current?.focus(), 0);
  }

  // ===== Atajos de teclado: / buscar · F2 cobrar · Esc volver · Enter registrar / nueva venta =====
  const atajos = useRef({});
  atajos.current = { etapa, pestana, iniciarCobro, registrarVenta, nuevaVenta, puedeRegistrar };

  useEffect(() => {
    function manejar(e) {
      const a = atajos.current;
      const activo = document.activeElement;
      const enCampo = /INPUT|SELECT|TEXTAREA/.test(activo?.tagName || '');
      const hayModal = !!document.querySelector('.pv-modal-fondo');
      if (hayModal) return;

      if (e.key === '/' && !enCampo) {
        e.preventDefault();
        setPestana('vender');
        setTimeout(() => buscadorRef.current?.focus(), 0);
      } else if (e.key === 'F2') {
        e.preventDefault();
        if (a.etapa === 'vender') a.iniciarCobro();
      } else if (e.key === 'Escape' && a.etapa === 'cobrar') {
        setEtapa('vender');
      } else if (e.key === 'Enter' && a.pestana === 'vender' && activo !== buscadorRef.current) {
        if (activo?.tagName === 'BUTTON' || activo?.tagName === 'SELECT') return; // Enter ya activa ese control
        if (a.etapa === 'cobrar' && a.puedeRegistrar) {
          e.preventDefault();
          a.registrarVenta();
        } else if (a.etapa === 'listo') {
          e.preventDefault();
          a.nuevaVenta();
        }
      }
    }
    window.addEventListener('keydown', manejar);
    return () => window.removeEventListener('keydown', manejar);
  }, []);

  // ===== Movimientos del bloque =====
  const totalesBloque = ventasBloque.reduce(
    (acc, v) => ({
      USD: acc.USD + Number(v.monto_usd || 0),
      COP: acc.COP + Number(v.monto_cop || 0),
      VES: acc.VES + Number(v.monto_ves || 0)
    }),
    { USD: 0, COP: 0, VES: 0 }
  );

  const feed = useMemo(
    () =>
      [
        ...ventasBloque.map((v) => ({ tipoFila: 'venta', fecha: v.fecha, venta: v })),
        ...movimientosCaja.map((ev) => ({ tipoFila: ev.tipo, fecha: ev.fecha, movimiento: ev }))
      ].sort((a, b) => new Date(b.fecha) - new Date(a.fecha)),
    [ventasBloque, movimientosCaja]
  );

  const feedFiltrado = feed.filter((f) => {
    const termino = busquedaMovimientos.trim().toLowerCase();
    if (!termino) return true;
    if (f.tipoFila === 'venta') {
      return (
        f.venta.numero_venta.toLowerCase().includes(termino) ||
        (f.venta.vendedor || '').toLowerCase().includes(termino) ||
        (f.venta.cliente_nombre || '').toLowerCase().includes(termino)
      );
    }
    return (f.movimiento.detalle || '').toLowerCase().includes(termino);
  });

  const totalPaginas = Math.max(1, Math.ceil(feedFiltrado.length / MOVIMIENTOS_POR_PAGINA));
  const paginaActual = Math.min(paginaMovimientos, totalPaginas);
  const feedPagina = feedFiltrado.slice((paginaActual - 1) * MOVIMIENTOS_POR_PAGINA, paginaActual * MOVIMIENTOS_POR_PAGINA);

  async function verDetalleVenta(ventaId) {
    try {
      const respuesta = await api.get(`/ventas/${ventaId}`);
      setVentaSeleccionada(respuesta.data);
    } catch (error) {
      toast.error('No se pudo cargar el detalle de la venta');
    }
  }

  // ===== Cuadre =====
  function montoDeLista(lista, moneda) {
    const fila = lista?.find((f) => f.moneda === moneda);
    return fila ? Number(fila.total) : 0;
  }

  function cuadreMoneda(m) {
    const fondo = Number(sesionCaja?.[`fondo_inicial_${m.toLowerCase()}`]) || 0;
    const ventasEfectivo = montoDeLista(resumenCaja?.ventas_efectivo, m);
    const ingresos = montoDeLista(resumenCaja?.movimientos.filter((mv) => mv.tipo === 'ingreso'), m);
    const egresos = montoDeLista(resumenCaja?.movimientos.filter((mv) => mv.tipo === 'egreso'), m);
    const abonos = montoDeLista(resumenCaja?.abonos_efectivo, m);
    // Vuelto que salió de la gaveta en este turno (ya viene descontado de las ventas en efectivo)
    const vueltoEntregado = ventasBloque
      .filter((v) => v.sesion_caja_id === sesionCaja?.id && v.vuelto_moneda === m)
      .reduce((acc, v) => acc + Number(v.vuelto_monto || 0), 0);
    return { fondo, ventasEfectivo, ingresos, egresos, abonos, vueltoEntregado, esperado: fondo + ventasEfectivo + ingresos - egresos + abonos };
  }

  // ===== Render =====
  const tasaTexto = tasa
    ? `1 $ = ${formatearMonto(tasa.usd_cop, 'COP')} · ${formatearMonto(convertirDesdeUSD(1, 'VES'), 'VES')}`
    : 'Cargando tasa…';

  return (
    <div className="pv">
      <EncabezadoPagina
        titulo="Ventas"
        subtitulo={
          bloque
            ? `Bloque ${bloque.numero}${bloque.nombre ? ` · ${bloque.nombre}` : ''} · abierto desde ${new Date(bloque.fecha_apertura).toLocaleString()}`
            : 'No hay bloque abierto: se abre uno solo con la primera venta'
        }
        estado={
          <>
            {sesionCaja ? (
              <PildoraEstado tono="ok">Caja abierta · {horaCorta(sesionCaja.fecha_apertura)}</PildoraEstado>
            ) : (
              <PildoraEstado tono="alerta">Sin caja abierta</PildoraEstado>
            )}
            <PildoraEstado title="Tasa vigente">{tasaTexto}</PildoraEstado>
          </>
        }
        pestanas={[
          { id: 'vender', etiqueta: 'Vender' },
          { id: 'movimientos', etiqueta: 'Movimientos del bloque', contador: feed.length },
          { id: 'cuadre', etiqueta: 'Cuadre de caja' }
        ]}
        activa={pestana}
        onCambiar={setPestana}
      >
        <Segmentado etiqueta="Moneda de la venta" opciones={OPCIONES_MONEDA} valor={monedaVenta} onCambiar={cambiarMonedaVenta} />
        <button onClick={() => navigate('/caja')} style={estiloBotonSecundario}>
          Ir a Caja
        </button>
      </EncabezadoPagina>

      {!sesionCaja && !cargandoInicial && (
        <div className="pv-aviso">
          <div>
            <strong>No hay una caja abierta.</strong> Puedes vender, pero para retirar o agregar efectivo y llevar el cuadre
            abre un turno de caja.
          </div>
          <button onClick={() => navigate('/caja')} style={estiloBotonSecundario}>
            <FiLogIn size={15} style={{ marginRight: 6, verticalAlign: '-2px' }} />
            Abrir caja
          </button>
        </div>
      )}

      {/* ===================== VENDER ===================== */}
      {pestana === 'vender' && (
        <div className="pv-pos">
          <section className="pv-tarjeta pv-catalogo">
            <label className="pv-buscador">
              <FiSearch size={19} />
              <input
                ref={buscadorRef}
                value={busqueda}
                onChange={(e) => setBusqueda(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    agregarDesdeBuscador();
                  } else if (e.key === 'Escape') {
                    setBusqueda('');
                  }
                }}
                placeholder="Buscar producto o escanear código"
                autoComplete="off"
                autoFocus
              />
              {busqueda ? (
                <button type="button" className="pv-limpiar" onClick={() => setBusqueda('')} aria-label="Limpiar búsqueda">
                  <FiX size={16} />
                </button>
              ) : (
                <kbd className="pv-tecla">/</kbd>
              )}
            </label>

            {categorias.length > 1 && (
              <div className="pv-categorias" role="group" aria-label="Categorías">
                {categorias.map((c) => (
                  <button key={c} type="button" className={categoria === c ? 'activa' : ''} aria-pressed={categoria === c} onClick={() => setCategoria(c)}>
                    {c}
                  </button>
                ))}
              </div>
            )}

            {cargandoInicial ? (
              <p className="pv-nota">Cargando productos…</p>
            ) : productosFiltrados.length === 0 ? (
              <p className="pv-nota">No hay productos con “{busqueda}”.</p>
            ) : (
              <>
                <div className="pv-productos">
                  {productosFiltrados.slice(0, PRODUCTOS_VISIBLES).map((p) => {
                    const enTicket = cantidadEnCarrito(p.id);
                    const disponible = p.stock - enTicket;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className="pv-producto"
                        disabled={disponible <= 0}
                        onClick={() => agregarAlCarrito(p)}
                        title={p.codigo ? `Código ${p.codigo}` : undefined}
                      >
                        {enTicket > 0 && <span className="pv-en-ticket">{enTicket}</span>}
                        <span className="pv-producto-cabeza">
                          {p.imagen_url && <img src={p.imagen_url} alt="" loading="lazy" />}
                          <span className="pv-producto-nombre">{p.nombre}</span>
                        </span>
                        <span className={`pv-stock${p.stock <= 0 ? ' agotado' : p.stock <= 10 ? ' bajo' : ''}`}>
                          {p.stock <= 0 ? 'Sin stock' : p.stock <= 10 ? `Quedan ${p.stock}` : `Stock ${p.stock}`}
                        </span>
                        <span className="pv-precio cifra-dinero">{formatearMonto(precioEnMonedaVenta(p), monedaVenta)}</span>
                      </button>
                    );
                  })}
                </div>
                {productosFiltrados.length > PRODUCTOS_VISIBLES && (
                  <p className="pv-nota">
                    Mostrando {PRODUCTOS_VISIBLES} de {productosFiltrados.length}. Escribe en el buscador o elige una categoría para encontrar el resto.
                  </p>
                )}
              </>
            )}
          </section>

          <aside ref={ticketRef} className="pv-tarjeta pv-ticket" aria-live="polite">
            {etapa === 'listo' && resultadoVenta ? (
              <PantallaListo
                resultado={resultadoVenta}
                onImprimir={() => imprimirDocumento('ticket')}
                onNueva={nuevaVenta}
              />
            ) : etapa === 'cobrar' ? (
              <PanelCobro
                total={total}

                monedaVenta={monedaVenta}
                pagos={pagos}
                metodosPago={metodosPago}
                recibido={recibido}
                faltante={faltante}
                vuelto={vuelto}
                convertir={convertir}
                onVolver={() => setEtapa('vender')}
                onCambiarMoneda={cambiarMonedaPago}
                onCambiarMetodo={cambiarMetodoPago}
                onMonto={(i, monto) => actualizarPago(i, { monto })}
                onReferencia={(i, referencia) => actualizarPago(i, { referencia })}
                onBillete={sumarBillete}
                onExacto={montoExacto}
                onAgregar={agregarLineaPago}
                onQuitar={quitarLineaPago}
                fiado={{
                  cliente: clienteSeleccionado,
                  mostrar: mostrarFiado,
                  setMostrar: setMostrarFiado,
                  busqueda: busquedaCliente,
                  buscar: buscarClientesEnVivo,
                  resultados: resultadosClientes,
                  elegir: elegirCliente,
                  quitar: () => setClienteSeleccionado(null),
                  crear: crearYElegirCliente,
                  creando: creandoCliente
                }}
                puedeRegistrar={puedeRegistrar}
                procesando={procesando}
                onRegistrar={registrarVenta}
              />
            ) : (
              <>
                <div className="pv-ticket-cabeza">
                  <h2>
                    Ticket <span>· {unidades} {unidades === 1 ? 'unidad' : 'unidades'}</span>
                  </h2>
                  {carrito.length > 0 && (
                    <button type="button" className="pv-enlace" onClick={() => setCarrito([])}>Vaciar</button>
                  )}
                </div>

                {carrito.length === 0 ? (
                  <div className="pv-vacio">
                    <FiShoppingBag size={38} />
                    <p>Toca un producto o escanea un código para empezar la venta</p>
                  </div>
                ) : (
                  <div className="pv-lineas">
                    {carrito.map((item) => (
                      <div key={item.producto.id} className="pv-linea">
                        <div>
                          <div className="pv-linea-nombre">{item.producto.nombre}</div>
                          <div className="pv-linea-unit cifra-dinero">{formatearMonto(precioEnMonedaVenta(item.producto), monedaVenta)} c/u</div>
                        </div>
                        <div className="pv-cantidad">
                          <button type="button" onClick={() => cambiarCantidad(item.producto.id, -1)} aria-label="Quitar uno">−</button>
                          <span className="cifra-dinero">{item.cantidad}</span>
                          <button type="button" onClick={() => cambiarCantidad(item.producto.id, 1)} aria-label="Agregar uno">+</button>
                        </div>
                        <div className="pv-linea-subtotal cifra-dinero">
                          {formatearMonto(precioEnMonedaVenta(item.producto) * item.cantidad, monedaVenta)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="pv-total">
                  <div className="pv-total-fila">
                    <span>Total</span>
                    <strong className="texto-display cifra-dinero">{formatearMonto(total, monedaVenta)}</strong>
                  </div>
                  {carrito.length > 0 && tasa && (
                    <div className="pv-equivalentes cifra-dinero">
                      {MONEDAS.filter((m) => m !== monedaVenta).map((m) => `≈ ${formatearMonto(convertir(total, monedaVenta, m), m)}`).join(' · ')}
                    </div>
                  )}
                  <button type="button" className="pv-boton pv-boton-rojo" disabled={carrito.length === 0} onClick={iniciarCobro}>
                    Cobrar {carrito.length > 0 && formatearMonto(total, monedaVenta)}
                    <kbd className="pv-tecla pv-tecla-clara">F2</kbd>
                  </button>
                </div>
              </>
            )}
          </aside>
        </div>
      )}

      {/* Barra fija de cobro en el celular. Va al body con un portal porque la animación de
          entrada de las páginas deja un transform que rompe el position: fixed */}
      {pestana === 'vender' && etapa === 'vender' && carrito.length > 0 &&
        createPortal(
          <div className="pv-barra-movil">
            <div>
              <span>{unidades} {unidades === 1 ? 'unidad' : 'unidades'}</span>
              <strong className="cifra-dinero">{formatearMonto(total, monedaVenta)}</strong>
            </div>
            <button type="button" className="pv-boton pv-boton-rojo" onClick={iniciarCobro}>Cobrar</button>
          </div>,
          document.body
        )}

      {/* ===================== MOVIMIENTOS ===================== */}
      {pestana === 'movimientos' && (
        <section className="pv-tarjeta pv-panel">
          <div className="pv-panel-cabeza">
            <div className="pv-resumen-bloque">
              <div><span>Ventas</span><strong className="cifra-dinero">{ventasBloque.length}</strong></div>
              {MONEDAS.filter((m) => totalesBloque[m] > 0).map((m) => (
                <div key={m}><span>Cobrado en {etiquetaMoneda(m)}</span><strong className="cifra-dinero">{formatearMonto(totalesBloque[m], m)}</strong></div>
              ))}
              {movimientosCaja.length > 0 && (
                <div><span>Movimientos de caja</span><strong className="cifra-dinero">{movimientosCaja.length}</strong></div>
              )}
            </div>
            <label className="pv-buscador pv-buscador-chico">
              <FiSearch size={16} />
              <input
                value={busquedaMovimientos}
                onChange={(e) => {
                  setBusquedaMovimientos(e.target.value);
                  setPaginaMovimientos(1);
                }}
                placeholder="Folio, vendedor, cliente o concepto"
              />
            </label>
          </div>

          {cargandoInicial && <p className="pv-nota">Cargando…</p>}
          {!cargandoInicial && feed.length === 0 && <p className="pv-nota">Todavía no hay movimientos en este bloque.</p>}
          {!cargandoInicial && feed.length > 0 && feedFiltrado.length === 0 && <p className="pv-nota">Sin resultados para esa búsqueda.</p>}

          {feedPagina.length > 0 && (
            <div className="tabla-scroll">
              <table className="pv-tabla">
                <thead>
                  <tr>
                    <th>Hora</th>
                    <th>Folio / tipo</th>
                    <th>Vendedor · concepto</th>
                    <th className="num">USD</th>
                    <th className="num">COP</th>
                    <th className="num">Bs</th>
                    <th className="num">Vuelto</th>
                  </tr>
                </thead>
                <tbody>
                  {feedPagina.map((f, i) => {
                    if (f.tipoFila === 'venta') {
                      const v = f.venta;
                      return (
                        <tr key={`v-${v.id}`} className="clicable" onClick={() => verDetalleVenta(v.id)}>
                          <td className="pv-hora">{horaCorta(v.fecha)}</td>
                          <td>
                            <span className="cifra-dinero">{v.numero_venta}</span>
                            {v.estado === 'fiado' && <span className="pv-etiqueta pv-etiqueta-ambar">Fiado</span>}
                          </td>
                          <td>{v.vendedor}{v.cliente_nombre ? ` · ${v.cliente_nombre}` : ''}</td>
                          {['usd', 'cop', 'ves'].map((k) => (
                            <td key={k} className="num cifra-dinero">{Number(v[`monto_${k}`]) > 0 ? formatearMonto(v[`monto_${k}`], k.toUpperCase(), { simbolo: false }) : '—'}</td>
                          ))}
                          <td className="num cifra-dinero pv-verde">
                            {Number(v.vuelto_monto) > 0 ? formatearMonto(v.vuelto_monto, v.vuelto_moneda) : '—'}
                          </td>
                        </tr>
                      );
                    }
                    const ev = f.movimiento;
                    const esSalida = ev.tipo === 'egreso';
                    return (
                      <tr key={`m-${i}`} className="pv-fila-caja">
                        <td className="pv-hora">{horaCorta(ev.fecha)}</td>
                        <td>
                          <span className={`pv-etiqueta ${esSalida ? 'pv-etiqueta-roja' : 'pv-etiqueta-verde'}`}>
                            {esSalida ? 'Retiro' : ev.tipo === 'abono' ? 'Abono' : 'Ingreso'}
                          </span>
                        </td>
                        <td>{ev.detalle}</td>
                        {MONEDAS.map((m) => (
                          <td key={m} className={`num cifra-dinero ${esSalida ? 'pv-rojo' : 'pv-verde'}`}>
                            {ev.moneda === m ? `${esSalida ? '−' : '+'}${formatearMonto(ev.monto, m, { simbolo: false })}` : '—'}
                          </td>
                        ))}
                        <td className="num">—</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {totalPaginas > 1 && (
            <div className="pv-paginacion">
              <button type="button" onClick={() => setPaginaMovimientos(Math.max(1, paginaActual - 1))} disabled={paginaActual === 1} style={estiloBotonSecundario}>
                Anterior
              </button>
              <span>Página {paginaActual} de {totalPaginas}</span>
              <button type="button" onClick={() => setPaginaMovimientos(Math.min(totalPaginas, paginaActual + 1))} disabled={paginaActual === totalPaginas} style={estiloBotonSecundario}>
                Siguiente
              </button>
            </div>
          )}
        </section>
      )}

      {/* ===================== CUADRE ===================== */}
      {pestana === 'cuadre' && (
        <section>
          {!sesionCaja ? (
            <div className="pv-tarjeta pv-panel pv-vacio">
              <p>El cuadre se lleva por turno de caja y ahora no hay ninguno abierto.</p>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                <button onClick={() => navigate('/caja')} style={estiloBotonPrimario}>Abrir caja</button>
                <button onClick={() => navigate('/financiero')} style={estiloBotonSecundario}>Ir al Financiero</button>
              </div>
            </div>
          ) : (
            <>
              <div className="pv-cuadre-acciones">
                <p className="pv-nota" style={{ margin: 0 }}>
                  Verificación rápida durante el turno. Para cerrar con conteo final y recibo impreso, ve a Caja.
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    onClick={() => setModalMovimiento('egreso')}
                    style={{ ...estiloBotonSecundario, borderColor: 'var(--rojo-cerveloza)', color: 'var(--rojo-cerveloza)' }}
                  >
                    − Retirar efectivo
                  </button>
                  <button onClick={() => setModalMovimiento('ingreso')} style={estiloBotonSecundario}>+ Agregar efectivo</button>
                </div>
              </div>

              {!resumenCaja ? (
                <p className="pv-nota">Cargando cuadre…</p>
              ) : (
                <div className="pv-cuadre">
                  {MONEDAS.map((m) => {
                    const c = cuadreMoneda(m);
                    // Igual que antes: una moneda sin fondo ni movimientos no se muestra
                    if (c.esperado === 0 && c.fondo === 0 && c.vueltoEntregado === 0 && m !== monedaVenta) return null;
                    const contado = conteoCaja[m];
                    const diferenciaConteo = contado === '' ? null : Number(contado) - c.esperado;
                    return (
                      <div key={m} className="pv-tarjeta pv-cuadre-moneda">
                        <h3>{m === 'VES' ? 'Bolívares' : m === 'USD' ? 'Dólares' : 'Pesos'}</h3>
                        <div className="pv-cuadre-fila"><span>Fondo inicial</span><span className="cifra-dinero">{formatearMonto(c.fondo, m)}</span></div>
                        <div className="pv-cuadre-fila"><span>+ Ventas en efectivo</span><span className="cifra-dinero">{formatearMonto(c.ventasEfectivo, m)}</span></div>
                        {c.ingresos > 0 && <div className="pv-cuadre-fila"><span>+ Ingresos</span><span className="cifra-dinero">{formatearMonto(c.ingresos, m)}</span></div>}
                        {c.abonos > 0 && <div className="pv-cuadre-fila"><span>+ Abonos de clientes</span><span className="cifra-dinero">{formatearMonto(c.abonos, m)}</span></div>}
                        <div className="pv-cuadre-fila"><span>− Retiros</span><span className="cifra-dinero">{formatearMonto(c.egresos, m)}</span></div>
                        <div className="pv-cuadre-fila pv-cuadre-total">
                          <span>Debe haber en gaveta</span>
                          <strong className="texto-display cifra-dinero">{formatearMonto(c.esperado, m)}</strong>
                        </div>
                        {c.vueltoEntregado > 0 && (
                          <div className="pv-cuadre-fila pv-verde pv-cuadre-info">
                            <span>Vuelto entregado en el turno (ya descontado)</span>
                            <span className="cifra-dinero">{formatearMonto(c.vueltoEntregado, m)}</span>
                          </div>
                        )}

                        <label className="pv-conteo">
                          <span>¿Cuánto hay contado?</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            placeholder="0"
                            value={contado}
                            onChange={(e) => {
                              const valor = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                              setConteoCaja((prev) => ({ ...prev, [m]: valor }));
                            }}
                          />
                        </label>
                        {diferenciaConteo !== null && Math.abs(diferenciaConteo) < 0.05 && (
                          <p className="pv-resultado-conteo pv-verde"><FiCheck size={15} /> Cuadra perfecto</p>
                        )}
                        {diferenciaConteo !== null && diferenciaConteo <= -0.05 && (
                          <p className="pv-resultado-conteo pv-rojo">Faltan {formatearMonto(-diferenciaConteo, m)}: revisa ventas y vueltos</p>
                        )}
                        {diferenciaConteo !== null && diferenciaConteo >= 0.05 && (
                          <p className="pv-resultado-conteo pv-rojo">Sobran {formatearMonto(diferenciaConteo, m)}: revisa ventas y vueltos</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {ventaSeleccionada && <ModalDetalleVenta datos={ventaSeleccionada} onCerrar={() => setVentaSeleccionada(null)} />}

      {modalMovimiento && sesionCaja && (
        <ModalMovimientoCaja
          sesionId={sesionCaja.id}
          tipoInicial={modalMovimiento}
          onCerrar={() => setModalMovimiento(null)}
          onGuardado={() => {
            setModalMovimiento(null);
            cargarResumenCaja(sesionCaja.id);
            cargarMovimientosCaja(sesionCaja.id);
          }}
        />
      )}

      <ReciboImprimible datos={ultimoRecibo} />
    </div>
  );
}

// ===================== Panel de cobro =====================
function PanelCobro({
  total, monedaVenta, pagos, metodosPago, recibido, faltante, vuelto, convertir,
  onVolver, onCambiarMoneda, onCambiarMetodo, onMonto, onReferencia, onBillete, onExacto, onAgregar, onQuitar,
  fiado, puedeRegistrar, procesando, onRegistrar
}) {
  const porcentaje = total > 0 ? Math.min(100, (recibido / total) * 100) : 0;
  const desglose = vuelto > 0 ? desgloseVuelto(vuelto, monedaVenta) : null;

  let textoBoton = 'Registrar venta';
  if (procesando) textoBoton = 'Registrando…';
  else if (faltante > 0 && fiado.cliente) textoBoton = `Registrar y fiar ${formatearMonto(faltante, monedaVenta)}`;
  else if (faltante > 0) textoBoton = `Faltan ${formatearMonto(faltante, monedaVenta)}`;
  else if (vuelto > 0) textoBoton = `Registrar · vuelto ${formatearMonto(vuelto, monedaVenta)}`;

  return (
    <div className="pv-cobro">
      <div className="pv-ticket-cabeza">
        <h2>Cobrar</h2>
        <button type="button" className="pv-enlace" onClick={onVolver}>
          <FiArrowLeft size={15} /> Ticket <kbd className="pv-tecla">Esc</kbd>
        </button>
      </div>

      <div className="pv-total pv-total-cobro">
        <div className="pv-total-fila">
          <span>Total a cobrar</span>
          <strong className="texto-display cifra-dinero">{formatearMonto(total, monedaVenta)}</strong>
        </div>
      </div>

      <div className="pv-cobro-cuerpo">
        <span className="pv-paso">¿Con qué paga el cliente?</span>

        {pagos.map((pago, i) => {
          const metodo = metodosPago.find((m) => m.id === Number(pago.metodo_pago_id));
          const efectivo = esEfectivo(metodo);
          return (
            <div key={i} className="pv-pago">
              <div className="pv-pago-cabeza">
                <Segmentado
                  claro
                  etiqueta="Moneda del pago"
                  opciones={OPCIONES_MONEDA}
                  valor={pago.moneda}
                  onCambiar={(m) => onCambiarMoneda(i, m)}
                />
                <select value={pago.metodo_pago_id} onChange={(e) => onCambiarMetodo(i, e.target.value)} aria-label="Método de pago">
                  {metodosParaMoneda(metodosPago, pago.moneda).map((m) => (
                    <option key={m.id} value={m.id}>{m.nombre}</option>
                  ))}
                </select>
                {pagos.length > 1 && (
                  <button type="button" className="pv-quitar" onClick={() => onQuitar(i)} aria-label="Quitar este pago">
                    <FiX size={18} />
                  </button>
                )}
              </div>

              <label className="pv-monto">
                <span>{pago.moneda === 'USD' ? '$' : etiquetaMoneda(pago.moneda)}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="0"
                  value={pago.monto}
                  autoFocus={i === pagos.length - 1}
                  onChange={(e) => onMonto(i, e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))}
                />
                {pago.moneda !== monedaVenta && Number(pago.monto) > 0 && (
                  <em className="cifra-dinero">≈ {formatearMonto(convertir(pago.monto, pago.moneda, monedaVenta), monedaVenta)}</em>
                )}
              </label>

              <div className="pv-billetes">
                <button type="button" className="pv-exacto" onClick={() => onExacto(i)}>Exacto</button>
                {efectivo && BILLETES_RAPIDOS[pago.moneda].map((b) => (
                  <button key={b} type="button" className="cifra-dinero" onClick={() => onBillete(i, b)}>
                    +{pago.moneda === 'USD' ? `$${b}` : new Intl.NumberFormat('es-CO').format(b)}
                  </button>
                ))}
                {pago.monto && <button type="button" onClick={() => onMonto(i, '')}>Borrar</button>}
              </div>

              {pago.moneda === 'VES' && <p className="pv-nota pv-nota-chica">Los pagos en Bs se cobran por punto de venta.</p>}
              {requiereReferencia(metodo) && (
                <input
                  className="pv-referencia"
                  placeholder="Banco / referencia (ej: Bancolombia, ref. 1234)"
                  value={pago.referencia || ''}
                  onChange={(e) => onReferencia(i, e.target.value)}
                />
              )}
            </div>
          );
        })}

        <button type="button" className="pv-boton pv-boton-borde" onClick={onAgregar}>
          + Otro pago (otra moneda o método)
        </button>

        <div className="pv-medidor" aria-hidden="true">
          <i className={faltante > 0 ? 'falta' : ''} style={{ width: `${porcentaje}%` }} />
        </div>
        <div className="pv-resumen-cobro">
          <div><span>Total</span><strong className="cifra-dinero">{formatearMonto(total, monedaVenta)}</strong></div>
          <div><span>Recibido</span><strong className="cifra-dinero">{formatearMonto(recibido, monedaVenta)}</strong></div>
          <div>
            <span>{faltante > 0 ? 'Falta' : 'Vuelto'}</span>
            <strong className={`cifra-dinero ${faltante > 0 ? 'pv-rojo' : 'pv-verde'}`}>{formatearMonto(faltante || vuelto, monedaVenta)}</strong>
          </div>
        </div>

        {faltante > 0 ? (
          <div className="pv-caja-vuelto falta">
            <h3>Falta por cobrar</h3>
            <div className="pv-caja-vuelto-monto texto-display cifra-dinero">{formatearMonto(faltante, monedaVenta)}</div>
            {fiado.cliente ? (
              <div className="pv-fiado-elegido">
                <span>Se fía a <strong>{fiado.cliente.nombre}</strong></span>
                <button type="button" className="pv-quitar" onClick={fiado.quitar} aria-label="Quitar cliente"><FiX size={16} /></button>
              </div>
            ) : !fiado.mostrar ? (
              <button type="button" className="pv-boton pv-boton-borde pv-boton-chico" onClick={() => fiado.setMostrar(true)}>
                <FiUserPlus size={15} /> Fiar el resto a un cliente
              </button>
            ) : (
              <div className="pv-fiado-buscar">
                <input
                  placeholder="Buscar cliente por nombre…"
                  value={fiado.busqueda}
                  onChange={(e) => fiado.buscar(e.target.value)}
                  autoFocus
                />
                {fiado.resultados.map((c) => (
                  <button key={c.id} type="button" className="pv-fiado-opcion" onClick={() => fiado.elegir(c)}>
                    {c.nombre} {c.telefono && <span>· {c.telefono}</span>}
                  </button>
                ))}
                {fiado.busqueda.trim() && fiado.resultados.length === 0 && (
                  <button type="button" className="pv-fiado-opcion pv-rojo" onClick={fiado.crear} disabled={fiado.creando}>
                    {fiado.creando ? 'Creando…' : `+ Crear cliente "${fiado.busqueda.trim()}"`}
                  </button>
                )}
                <button type="button" className="pv-enlace" onClick={() => fiado.setMostrar(false)}>Cancelar</button>
              </div>
            )}
          </div>
        ) : vuelto > 0 ? (
          <div className="pv-caja-vuelto">
            <h3>Vuelto a entregar en {etiquetaMoneda(monedaVenta)}</h3>
            <div className="pv-caja-vuelto-monto texto-display cifra-dinero">{formatearMonto(vuelto, monedaVenta)}</div>
            <Desglose desglose={desglose} moneda={monedaVenta} />
          </div>
        ) : recibido > 0 ? (
          <div className="pv-caja-vuelto">
            <h3>Pago exacto</h3>
            <div className="pv-caja-vuelto-monto texto-display">Sin vuelto</div>
          </div>
        ) : null}

        <button type="button" className={`pv-boton ${faltante > 0 && !fiado.cliente ? 'pv-boton-rojo' : 'pv-boton-verde'}`} disabled={!puedeRegistrar} onClick={onRegistrar}>
          {textoBoton}
          {puedeRegistrar && <kbd className="pv-tecla pv-tecla-clara">Enter</kbd>}
        </button>
      </div>
    </div>
  );
}

function Desglose({ desglose, moneda }) {
  if (!desglose || (desglose.piezas.length === 0 && !desglose.resto)) return null;
  return (
    <div className="pv-desglose">
      {desglose.piezas.map((p) => (
        <span key={p.valor} className="cifra-dinero">
          {formatearMonto(p.valor, moneda, { simbolo: moneda === 'USD' })} <b>×{p.cantidad}</b>
        </span>
      ))}
      {desglose.resto > 0 && (
        <span className="cifra-dinero">
          {moneda === 'USD' ? 'centavos' : 'resto'} <b>{formatearMonto(desglose.resto, moneda, { simbolo: moneda === 'USD' })}</b>
        </span>
      )}
    </div>
  );
}

// ===================== Venta registrada: entrega del vuelto =====================
function PantallaListo({ resultado, onImprimir, onNueva }) {
  const desglose = resultado.vueltoMonto > 0 ? desgloseVuelto(resultado.vueltoMonto, resultado.vueltoMoneda) : null;
  return (
    <div className="pv-listo">
      <div className="pv-listo-check"><FiCheck size={34} /></div>
      <div>
        <h2 className="texto-display">Venta registrada</h2>
        <p className="pv-nota cifra-dinero" style={{ textAlign: 'center', margin: '4px 0 0' }}>
          {resultado.folio} · {formatearMonto(resultado.total, resultado.moneda)}
        </p>
      </div>

      {resultado.vueltoMonto > 0 ? (
        <div className="pv-caja-vuelto">
          <h3>Entregue este vuelto al cliente</h3>
          <div className="pv-caja-vuelto-monto texto-display cifra-dinero">{formatearMonto(resultado.vueltoMonto, resultado.vueltoMoneda)}</div>
          <Desglose desglose={desglose} moneda={resultado.vueltoMoneda} />
        </div>
      ) : resultado.esFiado ? (
        <div className="pv-caja-vuelto falta">
          <h3>Quedó fiado a {resultado.cliente}</h3>
          <div className="pv-caja-vuelto-monto texto-display cifra-dinero">{formatearMonto(resultado.saldoFiado, resultado.moneda)}</div>
        </div>
      ) : (
        <p className="pv-nota" style={{ textAlign: 'center' }}>Pago exacto, sin vuelto.</p>
      )}

      <button type="button" className="pv-boton pv-boton-borde" onClick={onImprimir}>
        <FiPrinter size={17} /> Imprimir recibo
      </button>
      <button type="button" className="pv-boton pv-boton-rojo" onClick={onNueva} autoFocus>
        Nueva venta <kbd className="pv-tecla pv-tecla-clara">Enter</kbd>
      </button>
    </div>
  );
}

// ===================== Detalle de una venta =====================
function ModalDetalleVenta({ datos, onCerrar }) {
  return (
    <div className="pv-modal-fondo" onClick={onCerrar}>
      <div className="pv-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="pv-ticket-cabeza">
          <h2 className="cifra-dinero">{datos.venta.numero_venta}</h2>
          <button type="button" className="pv-quitar" onClick={onCerrar} aria-label="Cerrar"><FiX size={18} /></button>
        </div>
        <div className="pv-modal-cuerpo">
          {datos.venta.estado === 'fiado' && <span className="pv-etiqueta pv-etiqueta-ambar">Fiado · pendiente de pago</span>}
          {datos.cliente && (
            <p style={{ fontSize: 14, margin: '8px 0 0' }}>
              Cliente: <strong>{datos.cliente.nombre}</strong>
              {datos.fiado && (
                <span className="pv-rojo"> · Saldo pendiente: {formatearMonto(datos.fiado.saldo_pendiente_original, datos.fiado.moneda)}</span>
              )}
            </p>
          )}

          <h3 className="pv-modal-titulo">Productos</h3>
          {datos.detalles.map((d) => (
            <div key={d.id} className="pv-cuadre-fila">
              <span>{d.cantidad} × {d.nombre}</span>
              <span className="cifra-dinero">{formatearMonto(d.subtotal_original, d.moneda_original)}</span>
            </div>
          ))}

          <h3 className="pv-modal-titulo">Pagos</h3>
          {datos.pagos.map((p) => (
            <div key={p.id} className="pv-cuadre-fila">
              <span>
                {p.metodo_nombre} ({etiquetaMoneda(p.moneda)})
                {p.referencia && <small className="pv-nota" style={{ display: 'block' }}>Ref: {p.referencia}</small>}
              </span>
              <span className="cifra-dinero">{formatearMonto(p.monto, p.moneda)}</span>
            </div>
          ))}

          {Number(datos.venta.vuelto_monto) > 0 && (
            <div className="pv-cuadre-fila pv-cuadre-total pv-verde">
              <span>Vuelto entregado</span>
              <strong className="cifra-dinero">{formatearMonto(datos.venta.vuelto_monto, datos.venta.vuelto_moneda)}</strong>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===================== Retiro / ingreso de efectivo =====================
function ModalMovimientoCaja({ sesionId, tipoInicial, onCerrar, onGuardado }) {
  const [tipo, setTipo] = useState(tipoInicial || 'egreso');
  const [concepto, setConcepto] = useState('');
  const [moneda, setMoneda] = useState('COP');
  const [monto, setMonto] = useState('');
  const [guardando, setGuardando] = useState(false);

  async function manejarSubmit(e) {
    e.preventDefault();
    if (!concepto.trim() || !monto) {
      toast.error('Completa el concepto y el monto');
      return;
    }
    setGuardando(true);
    try {
      await api.post('/caja/movimiento', { sesion_caja_id: sesionId, tipo, concepto: concepto.trim(), moneda, monto: Number(monto) });
      toast.success(tipo === 'egreso' ? 'Retiro registrado' : 'Ingreso registrado');
      onGuardado();
    } catch (error) {
      toast.error(error.response?.data?.message || 'No se pudo registrar el movimiento');
    } finally {
      setGuardando(false);
    }
  }

  return (
    <div className="pv-modal-fondo" onClick={onCerrar}>
      <form className="pv-modal" onSubmit={manejarSubmit} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="pv-ticket-cabeza">
          <h2>{tipo === 'egreso' ? 'Retirar efectivo de caja' : 'Agregar efectivo a caja'}</h2>
          <button type="button" className="pv-quitar" onClick={onCerrar} aria-label="Cerrar"><FiX size={18} /></button>
        </div>
        <div className="pv-modal-cuerpo" style={{ display: 'grid', gap: 12 }}>
          <Segmentado
            claro
            etiqueta="Tipo de movimiento"
            opciones={[{ valor: 'egreso', etiqueta: 'Retiro' }, { valor: 'ingreso', etiqueta: 'Ingreso extra' }]}
            valor={tipo}
            onCambiar={setTipo}
          />
          <input
            className="pv-referencia"
            placeholder={tipo === 'egreso' ? 'Motivo del retiro (ej: pago a proveedor de hielo)' : 'Motivo del ingreso'}
            value={concepto}
            onChange={(e) => setConcepto(e.target.value)}
            autoFocus
          />
          <Segmentado claro etiqueta="Moneda" opciones={OPCIONES_MONEDA} valor={moneda} onCambiar={setMoneda} />
          <label className="pv-monto">
            <span>{moneda === 'USD' ? '$' : etiquetaMoneda(moneda)}</span>
            <input
              type="text"
              inputMode="decimal"
              placeholder="0"
              value={monto}
              onChange={(e) => setMonto(e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))}
            />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={onCerrar} style={{ ...estiloBotonSecundario, flex: 1 }}>Cancelar</button>
            <button type="submit" disabled={guardando} style={{ ...estiloBotonPrimario, flex: 1, justifyContent: 'center' }}>
              {guardando ? 'Guardando…' : 'Registrar'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

const estiloBotonPrimario = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '10px 16px',
  backgroundColor: 'var(--rojo-cerveloza)',
  color: 'var(--blanco-hueso)',
  border: 'none',
  borderRadius: 'var(--radio-sm)',
  fontFamily: 'var(--fuente-base)',
  fontWeight: 600,
  fontSize: '14px',
  cursor: 'pointer'
};

const estiloBotonSecundario = {
  padding: '10px 16px',
  backgroundColor: 'transparent',
  border: 'var(--borde-fino)',
  borderRadius: 'var(--radio-sm)',
  fontFamily: 'var(--fuente-base)',
  fontWeight: 600,
  fontSize: '13px',
  cursor: 'pointer'
};

export default Ventas;
