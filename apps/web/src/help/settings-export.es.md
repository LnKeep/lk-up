---
title: Exportar
video:
---
Los datos de su planta en CSV o Excel (xlsx) para una hoja de cálculo, o en JSON para otro
programa. Lo usan los gerentes y administradores.

## Qué puede hacer

- Elija un **Sitio** o **Todos mis sitios**, y una fecha **Desde** y **Hasta** para órdenes de
  trabajo, solicitudes y paradas; sin fechas se exporta todo.
- Descargue cualquier lista —activos, ubicaciones, órdenes de trabajo, solicitudes, paradas,
  repuestos, proveedores y más— con su botón **CSV**, **JSON** o **xlsx**.
- **Mano de obra**, **Otros costos** y **Costos por código contable** son archivos de dinero: solo
  contienen los sitios donde usted ve los costos. Con **Todos mis sitios** dejan fuera un sitio donde
  usted es operador, y para ese sitio sus botones quedan apagados.
- En las demás listas que contienen dinero —órdenes de trabajo, activos, repuestos, movimientos,
  precios de proveedores y conteos de inventario— las columnas de dinero quedan vacías para un sitio
  donde usted no ve los costos. El resto de la fila sí aparece.
- El archivo de solicitudes tiene una última columna, **kind** (`request` o `remark`), y el de
  órdenes de trabajo otra, **quick_fix** (`yes` para un arreglo rápido). El archivo de solicitudes de
  un gerente deja fuera las observaciones **Solo planta**; el de un administrador las incluye.
- Marque **Incluir registros eliminados** para agregar los registros que se eliminaron.
- Como administrador, pulse **Todo (JSON)** para tener en un archivo todos los registros que puede
  leer.

**Consejo:** las exportaciones vienen del servidor, así que este dispositivo debe estar en línea;
los CSV de activos y repuestos se abren tal cual en sus importaciones.
