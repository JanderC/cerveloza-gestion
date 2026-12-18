// Banda oscura de marca que encabeza cada módulo: título, descripción, estado,
// acciones y (opcional) pestañas para cambiar de vista dentro del módulo.
//
// pestanas: [{ id, etiqueta, contador? }] · activa: id de la pestaña visible · onCambiar(id)
function EncabezadoPagina({ titulo, subtitulo, estado, children, pestanas, activa, onCambiar }) {
  return (
    <header className={`encabezado-pagina${pestanas?.length ? ' con-pestanas' : ''}`}>
      <div className="ep-fila">
        <div className="ep-textos">
          <h1 className="ep-titulo">{titulo}</h1>
          {subtitulo && <p className="ep-subtitulo">{subtitulo}</p>}
        </div>
        {estado && <div className="ep-estado">{estado}</div>}
        {children && <div className="ep-acciones">{children}</div>}
      </div>

      {pestanas?.length > 0 && (
        <nav className="ep-pestanas" role="tablist">
          {pestanas.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={activa === p.id}
              className={activa === p.id ? 'activa' : ''}
              onClick={() => onCambiar?.(p.id)}
            >
              {p.etiqueta}
              {p.contador != null && <span className="ep-contador">{p.contador}</span>}
            </button>
          ))}
        </nav>
      )}
    </header>
  );
}

// Píldora de estado para la banda (ej: "Caja abierta", tasa vigente)
export function PildoraEstado({ tono = 'neutro', children, title }) {
  return (
    <span className={`ep-pildora ep-pildora-${tono}`} title={title}>
      {tono !== 'neutro' && <i aria-hidden="true" />}
      {children}
    </span>
  );
}

// Selector segmentado (ej: moneda de venta) con el estilo de la banda
export function Segmentado({ opciones, valor, onCambiar, etiqueta, claro = false }) {
  return (
    <div className={`segmentado${claro ? ' segmentado-claro' : ''}`} role="group" aria-label={etiqueta}>
      {opciones.map((o) => (
        <button
          key={o.valor}
          type="button"
          aria-pressed={valor === o.valor}
          className={valor === o.valor ? 'activo' : ''}
          onClick={() => onCambiar(o.valor)}
        >
          {o.etiqueta}
        </button>
      ))}
    </div>
  );
}

export default EncabezadoPagina;
