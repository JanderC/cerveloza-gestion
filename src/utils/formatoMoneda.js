// Formato de dinero y ayudas para el cobro (billetes rápidos y desglose del vuelto).

export const MONEDAS = ['USD', 'COP', 'VES'];

export function etiquetaMoneda(m) {
  return m === 'VES' ? 'Bs' : m;
}

// Los pesos se manejan sin decimales en la caja; USD y Bs con 2.
export function decimalesDe(moneda) {
  return moneda === 'COP' ? 0 : 2;
}

export function redondearMoneda(valor, moneda) {
  const f = 10 ** decimalesDe(moneda);
  return Math.round((Number(valor) + Number.EPSILON) * f) / f;
}

// 17500 COP -> "17.500 COP" · 4.5 USD -> "$4,50" · 1234.5 VES -> "1.234,50 Bs"
export function formatearMonto(valor, moneda, { simbolo = true } = {}) {
  const numero = Number(valor) || 0;
  const d = moneda === 'COP' && !Number.isInteger(redondearMoneda(numero, 'USD')) ? 2 : decimalesDe(moneda);
  const texto = new Intl.NumberFormat('es-CO', { minimumFractionDigits: d, maximumFractionDigits: d }).format(numero);
  if (!simbolo) return texto;
  if (moneda === 'USD') return `$${texto}`;
  return `${texto} ${etiquetaMoneda(moneda)}`;
}

// Billetes que la cajera toca para sumar lo que le entregan (solo efectivo)
export const BILLETES_RAPIDOS = {
  COP: [2000, 5000, 10000, 20000, 50000, 100000],
  USD: [1, 5, 10, 20, 50, 100],
  VES: []
};

// Billetes y monedas con los que se puede armar un vuelto
const DENOMINACIONES = {
  COP: [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50],
  USD: [100, 50, 20, 10, 5, 1]
};

// 17.500 COP -> [{ valor: 10000, cantidad: 1 }, { valor: 5000, cantidad: 1 }, { valor: 2000, ...}, { valor: 500, ...}]
// Lo que no se puede armar con billetes (centavos de USD, residuos) va como { resto }.
export function desgloseVuelto(monto, moneda) {
  const denominaciones = DENOMINACIONES[moneda];
  if (!denominaciones) return { piezas: [], resto: Number(monto) || 0 };
  let restante = Math.round((Number(monto) || 0) * 100) / 100;
  const piezas = [];
  for (const valor of denominaciones) {
    const cantidad = Math.floor((restante + 1e-6) / valor);
    if (cantidad > 0) {
      piezas.push({ valor, cantidad });
      restante = Math.round((restante - cantidad * valor) * 100) / 100;
    }
  }
  return { piezas, resto: restante > 0.004 ? restante : 0 };
}
