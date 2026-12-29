# Guía de introducción a CodeWorks ERP

[English](en.md) · [Bahasa Indonesia](id.md) · **Español** · [Português (Brasil)](pt.md) · [Français](fr.md) · [Deutsch](de.md) · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

Esta guía acompaña a un usuario nuevo desde la instalación hasta la primera venta y después explica todas las funciones, página por página. No hace falta saber contabilidad. Lea en orden hasta **Su primer día** y use el resto como material de consulta.

Los ejemplos usan Kopi Senja, una distribuidora de café de Indonesia. Compra 20 bolsas de café en grano y vende 5. Puede seguir la guía con estas cifras o usar las suyas.

**Qué necesita:** un equipo con Windows y el archivo de instalación. La aplicación guarda todos los datos en ese equipo y funciona sin internet.

> [!WARNING]
> Si sigue el ejemplo, use una empresa de práctica, no la real. Una vez que contabiliza una factura, queda registrada, y ya no se pueden cambiar el país ni la moneda.

## Instale la aplicación y configure su empresa

Ejecute el instalador y siga los pasos. Después abra CodeWorks ERP desde el menú Inicio. La primera vez que se abre, le pide cuatro cosas:

1. **Idioma.** Elija uno de los nueve idiomas y haga clic en **Continuar**. Esta guía usa el español.
2. **Tu cuenta.** Elija un nombre de usuario y una contraseña de al menos 8 caracteres y haga clic en **Crear cuenta**. Esta es la cuenta de administrador.
3. **Tu empresa.** Escriba `Kopi Senja` como nombre de la empresa. Elija Indonesia como país e IDR como moneda y haga clic en **Continuar**.
4. **Tus módulos.** Haga clic en **Comercio o distribución**. La aplicación marca los módulos adecuados para ese tipo de negocio. Haga clic en **Empezar a usar CodeWorks ERP**.

Aparece una ventana con el título **Sus libros están listos**. Haga clic en **Omitir por ahora** para seguir esta guía, o haga primero el recorrido de un minuto.

> [!WARNING]
> A continuación, la aplicación muestra su **código de recuperación**, una sola vez. Anótelo y guárdelo fuera de este equipo: con él podrá crear una nueva contraseña si olvida la suya. No hay correo de recuperación, porque su cuenta existe solo en su equipo.

## Conozca la aplicación

Al entrar verá el **Panel**, que muestra las ventas, la utilidad (la ganancia) y lo que le deben los clientes. El menú de la izquierda está agrupado según el trabajo que se hace:

| Grupo del menú | Páginas | Para qué sirve |
| --- | --- | --- |
| Ventas y clientes | Caja minorista (POS), Ventas, Clientes, CRM | Vender, facturar y ver quién le debe |
| Compras e inventario | Compras, Proveedores, Inventario | Registrar lo que compra y revisar las existencias |
| Operaciones | Fabricación, Proyectos, Construcción | Fabricar productos y gestionar trabajos para clientes |
| Finanzas | Contabilidad, Conciliación bancaria, Activos fijos, Reportes | Ver la utilidad, el efectivo y los impuestos |
| Personal | Asistencia, Permisos, Gastos, Nómina | Controlar las horas y pagar al personal |
| Sistema | Configuración, Perfil de la empresa, Respaldo, Registro de auditoría, Papelera | Cuidar la aplicación y sus datos |

Solo verá los módulos que eligió durante la configuración inicial. Un administrador puede activar los demás en **Configuración > Módulos**; desactivar uno no borra nada.

Dos atajos de teclado ahorran muchos clics:

- **Ctrl+K** busca en toda la aplicación. Escriba `Nueva factura` o el nombre de un cliente y presione Enter.
- **F1** abre la ayuda de la página en la que está.

La lista **Primeros pasos** del Panel marca cada paso de la configuración a medida que lo completa. Haga clic en Personalizar en el Panel para añadir, mover o quitar sus elementos.

## Cómo se conectan las partes

Cada dato se introduce una sola vez. Cuando contabiliza una factura de proveedor o una factura de venta, el inventario, la contabilidad y los reportes se actualizan a partir de ella.

```mermaid
flowchart TD
  suppliers["Proveedores"] --> purchasing["<b>Compras</b><br>órdenes, facturas, devoluciones"]
  manufacturing["Fabricación"] --> inventory["<b>Inventario</b><br>existencias por almacén"]
  crm["CRM, proyectos, caja"] --> sales["<b>Ventas</b><br>pedidos, facturas, devoluciones"]
  purchasing -- "entradas" --> inventory
  inventory -- "salidas" --> sales
  purchasing -- "lo que usted debe" --> accounting["<b>Contabilidad</b><br>se registra sola cada vez que contabiliza un documento"]
  inventory -- "valor y costo del stock" --> accounting
  sales -- "lo que usted gana" --> accounting
  people["<b>Nómina y gastos</b><br>salarios, reembolsos"] --> accounting
  accounting --> reports["<b>Panel y Reportes</b><br>utilidad, efectivo, quién le debe, impuestos"]
```

## Su primer día

Compre 20 bolsas de café, venda 5 y vea una utilidad bruta de Rp 250.000. Los campos que no se mencionan aquí pueden quedarse como están.

### Añada un artículo, un cliente y un proveedor

1. Abra **Inventario** y haga clic en **Nuevo artículo**. Introduzca el nombre `Arabica Beans 1 kg`, la unidad `bolsa`, el stock mínimo `5`, el costo de compra `100000` y el precio de venta `150000`. Haga clic en **Guardar**.
2. Abra **Clientes** y haga clic en **Nuevo cliente**. Introduzca el nombre `Warung Melati` y un plazo de pago de `30` días. Haga clic en **Guardar**.
3. Abra **Proveedores** y haga clic en **Nuevo proveedor**. Introduzca el nombre `Gayo Roasters` y un plazo de pago de `14` días. Haga clic en **Guardar**.

### Compre mercancía

1. Abra **Compras**, elija la pestaña **Facturas** y haga clic en **Nueva factura**.
2. Elija el proveedor Gayo Roasters y el artículo Arabica Beans, e introduzca una cantidad de `20`. El costo y el impuesto del 11% se completan solos.
3. Compruebe que el total es Rp 2.220.000 y haga clic en **Guardar**. La factura queda como borrador.
4. Haga clic en **Contabilizar** y otra vez en **Contabilizar** para confirmar. Las 20 bolsas ya están en el inventario.

> [!NOTE]
> Un borrador no cambia nada. Al contabilizar se actualizan el inventario y los libros contables. Después ya no se puede editar el documento; solo se puede anular o corregir.

### Venda y cobre

1. Abra **Ventas**, elija la pestaña **Facturas** y haga clic en **Nueva factura**.
2. Elija el cliente Warung Melati y el artículo Arabica Beans, e introduzca una cantidad de `5`.
3. Compruebe que el total es Rp 832.500 y haga clic en **Guardar**.
4. Haga clic en **Contabilizar** y confirme. Use **Imprimir / PDF** para darle una copia al cliente.
5. Cuando llegue el dinero, haga clic en **Recibir pago**, elija Banco o Efectivo y haga clic en **Guardar cobro**. La factura ahora aparece como **Pagada**.

Para pagar al proveedor, abra su factura, haga clic en **Pagar factura** y después en **Guardar pago**.

### Compruebe el resultado

Abra **Reportes**. El Estado de resultados muestra:

|  | Monto | De dónde sale |
| --- | --: | --- |
| Ingresos netos | Rp 750.000 | 5 bolsas a Rp 150.000, sin impuesto |
| Costo de ventas | Rp 500.000 | 5 bolsas a Rp 100.000 |
| Utilidad bruta | Rp 250.000 | Ingresos menos costo |

**Inventario** muestra las 15 bolsas que quedan, con un valor de Rp 1.500.000. El impuesto que cobró no es un ingreso, así que no forma parte de la utilidad.

## Ventas y clientes

### Ventas

Aquí están todos los documentos de venta, con una pestaña para cada tipo. La mercancía solo sale del inventario al contabilizar una factura o al enviar una nota de entrega.

| Pestaña | Para qué sirve |
| --- | --- |
| Cotizaciones | Una oferta de precio. Cuando el cliente la acepta, conviértala en pedido o factura sin volver a escribirla |
| Pedidos | Lo que un cliente ha acordado comprar. Confírmelo y después entréguelo y factúrelo |
| Notas de entrega | Mercancía que sale de su almacén. Un pedido se puede enviar en varias entregas |
| Facturas | Lo que el cliente debe pagar. Registre aquí los pagos, totales o parciales |
| Notas de crédito | Devoluciones y correcciones de precio de una factura contabilizada |
| Facturas recurrentes | Borradores que se crean solos cada semana o cada mes, para cuotas fijas o suscripciones |
| Listas de precios | Precios especiales para grupos de clientes, como mayoristas, con precios más bajos para cantidades más grandes |
| Comisión | Lo que gana cada vendedor, según las ventas antes de impuestos y descontando las devoluciones |
| Antigüedad de cuentas por cobrar | Quién le debe dinero, agrupado según el tiempo de atraso |

¿Se equivocó en una factura contabilizada? Use **Anular** para cancelarla por completo o **Nota de crédito** para corregir una parte.

### Clientes

La lista de clientes muestra los datos de contacto, las condiciones de pago, el saldo pendiente y la parte vencida. Haga clic en un cliente para ver todos sus documentos, registrar un solo pago para varias facturas con **Recibir pago** o imprimir un estado de cuenta desde **Libro de cuentas por cobrar**.

Para traer una lista que ya tiene, haga clic en **Plantilla**, rellene el archivo de Excel y haga clic en **Importar**. Verá una vista previa antes de que se guarde nada.

### CRM

El CRM sigue una posible venta desde el primer contacto hasta la cotización.

1. Añada la persona o la empresa en **Contactos**.
2. Haga clic en **Nueva oportunidad** en el contacto e introduzca el valor esperado.
3. En la pestaña **Embudo**, use **Mover a** a medida que avanza la oportunidad.
4. Elija **Ganar**. La aplicación crea el cliente y un borrador de cotización.

Use **Actividades** para llamadas, reuniones y tareas; los recordatorios aparecen en la campana de la parte superior. Los empleados ven solo sus propios contactos y oportunidades, y los administradores ven los de todos.

### Caja minorista (POS)

Es una caja rápida para tiendas. Cada venta es una factura pagada, así que el inventario y los libros se actualizan solos.

1. Haga clic en **Abrir turno** e introduzca el efectivo que ya hay en la caja.
2. Escanee un código de barras o escriba parte del nombre del artículo.
3. Presione **F9** para cobrar en efectivo, con tarjeta, por transferencia o con QRIS.
4. Al final del día, haga clic en **Cerrar turno** e introduzca el efectivo que contó. Si hay alguna diferencia, queda registrada.

## Compras e inventario

### Compras

Esta página abarca todo el proceso de compra, desde la solicitud de un empleado hasta la factura del proveedor. Las empresas pequeñas a menudo solo necesitan **Facturas**.

| Pestaña | Para qué sirve |
| --- | --- |
| Solicitudes | Un empleado pide que se compre algo y un administrador lo aprueba |
| Órdenes de compra | Su pedido a un proveedor. No cambia el inventario ni lo que usted debe |
| Recepciones de mercancía | Mercancía que llega antes que su factura. El inventario aumenta ahora y la factura se registra después, a partir de la recepción |
| Facturas | Lo que debe pagar a un proveedor. Si contabiliza una factura de mercancía que aún no ha recibido, también se suma al inventario |
| Costos de adquisición | Flete, aranceles y otros cargos, repartidos entre la mercancía a la que corresponden |
| Notas de débito (devoluciones) | Mercancía devuelta a un proveedor. Reducen lo que usted debe |
| Antigüedad de cuentas por pagar | Lo que usted debe, agrupado según el tiempo de atraso |

### Proveedores

Esta lista funciona igual que Clientes, pero para las empresas a las que usted compra. Defina con cuidado las condiciones de pago, porque determinan la fecha de vencimiento de cada factura. Abra un proveedor y haga clic en **Pagar facturas** para pagar varias facturas a la vez.

### Inventario

Inventario muestra qué artículos tiene, cuánto hay y cuánto vale. La aplicación valora las existencias a su costo promedio de compra.

| Pestaña | Para qué sirve |
| --- | --- |
| Artículos | Sus productos y servicios, con precios y stock mínimo |
| Lotes | Lotes y números de serie, con fechas de caducidad y un historial de adónde fue cada uno |
| Reaprovisionamiento | Sugiere qué comprar cuando quedan pocas existencias y crea borradores de órdenes de compra |
| Conteo y ajustes de stock | Compare lo que hay en el estante con la aplicación y corrija la diferencia |
| Transferencias entre almacenes | Mueva mercancía entre sus almacenes |
| Almacenes | Los lugares donde guarda la mercancía |

Para controlar un artículo por lote o número de serie, configure **Seguimiento** al crearlo. Así, las ventas toman primero el lote que caduca antes.

### Fabricación

Use esta página si fabrica productos a partir de otros.

1. En **Listas de materiales**, indique los componentes de un producto terminado, además de la mano de obra y los gastos indirectos.
2. En **Órdenes de trabajo**, elija qué fabricar y cuántas unidades.
3. Complete la orden de trabajo. Los componentes salen del inventario y los productos terminados entran a su costo real.

**Plan de producción** compara los pedidos con el inventario y crea borradores de órdenes de trabajo para lo que falta.

## Finanzas

### Contabilidad

Las facturas de venta, las facturas de proveedor y los pagos crean sus propios asientos contables, así que la mayoría de los días no necesitará entrar en esta página.

| Pestaña | Para qué sirve |
| --- | --- |
| Catálogo de cuentas | La lista de cuentas, como caja, ventas y alquiler, con sus saldos |
| Diario | Todos los asientos contables. Añada uno a mano solo para saldos iniciales y correcciones |
| Balance de comprobación y libro mayor | Todos los saldos en una fecha, o todos los movimientos de una cuenta |
| Caja y bancos | Sus cajas de efectivo y cuentas bancarias |
| Presupuesto | Un plan anual por cuenta, comparado cada mes con las cifras reales |

**Cerrar periodo** bloquea todo hasta una fecha, para que nadie pueda cambiar por accidente un mes terminado. Un administrador puede volver a abrirlo.

### Conciliación bancaria

Esta página compara el extracto bancario con sus libros. Descargue el extracto como CSV desde la banca en línea, haga clic en **Importar extracto** y después en **Conciliar automáticamente**. Concilie a mano las filas restantes. Si una comisión bancaria aún no está en sus libros, use **Contabilizar desde el extracto**.

### Activos fijos

Registre los equipos, vehículos y edificios que conserva durante años. Cada mes, haga clic en **Ejecutar depreciación** para registrar qué parte de su costo se ha consumido. Si lo hace dos veces no pasa nada, porque los meses ya registrados se omiten.

### Reportes

Todos los reportes se pueden imprimir, guardar como PDF o exportar como CSV.

| Su pregunta | Reporte |
| --- | --- |
| ¿Gané dinero? | Estado de resultados |
| ¿Qué tengo y qué debo? | Balance general |
| ¿Adónde fue el efectivo? | Flujo de efectivo |
| ¿Qué pasó en una cuenta? | Libro mayor |
| ¿Quién compra más y qué se vende mejor? | Ventas por cliente, Ventas por artículo, Ventas por período |
| ¿Dónde gasto más? | Compras por proveedor |
| ¿Quién está atrasado en sus pagos y a quién le debo? | Antigüedad de cuentas por cobrar, Antigüedad de cuentas por pagar |
| ¿Cuánto vale mi inventario? | Resumen de inventario |
| ¿Cuánto IVA declaro? | IVA (PPN), con una exportación de e-Faktur para Indonesia |

## Proyectos y construcción

Las dos páginas muestran la utilidad de cada trabajo para un cliente. Cada vez que factura, se crea un borrador, que usted revisa y contabiliza en Ventas.

|  | Proyectos | Construcción |
| --- | --- | --- |
| Pensado para | Informática, consultoría y agencias | Obras de construcción |
| Formas de facturar | Precio fijo, horas trabajadas o un pago mensual fijo | Anticipo y después cobros por avance, como parte del contrato |
| Controla | Tarifas del equipo, hojas de horas, tareas e hitos | Presupuesto frente a costo real, órdenes de cambio y materiales llevados a la obra |
| Función especial | Las horas se pueden marcar como no facturables | Guarda la retención (una parte del pago) hasta la entrega de la obra |

Vincule las facturas de proveedor al proyecto para que cuenten como costos.

## Personal

Primero añada a sus empleados en **Nómina > Empleados**. Para que alguien pueda registrar su entrada, solicitar permisos o presentar gastos, vincule su cuenta de usuario con su ficha de empleado en **Asistencia > Personas**.

### Asistencia

Los empleados hacen clic en **Registrar entrada** y **Registrar salida**, o un administrador importa el archivo CSV de un reloj de huella o de reconocimiento facial. **Informe mensual** suma los días y las horas de cada empleado.

### Permisos

Los empleados hacen clic en **Solicitar permiso** y eligen el tipo y las fechas. Los administradores aprueban las solicitudes, definen los tipos de permiso y deciden cuántos días tiene cada persona. Los permisos sin sueldo aprobados se pueden descontar del salario; esa opción está desactivada hasta que usted la active en la pestaña **Nómina** de la página Permisos.

### Gastos

Los empleados piden el reembolso de lo que pagaron por la empresa, con fotos de los recibos. Un administrador aprueba el gasto y después lo paga en **Por pagar**. Antes del primer gasto, añada al menos un tipo de gasto en **Categorías**.

### Nómina

Las reglas de impuestos y seguridad social de Nómina son las de Indonesia: PPh 21, BPJS y el THR, la paga extra por festividad.

1. Elija el mes y haga clic en **Preparar nómina**. Cada empleado activo tiene una línea.
2. Edite las líneas para añadir horas extra, bonos o días sin sueldo.
3. Elija la cuenta bancaria y haga clic en **Pagar y contabilizar**.
4. Imprima los recibos de nómina y descargue el archivo de transferencias bancarias.

## Administración de la aplicación

Solo los administradores ven estas páginas. Antes de su primera factura real, complete el perfil de la empresa, revise los números de documento y configure una copia de seguridad.

### Perfil de la empresa y Configuración

**Perfil de la empresa** contiene el nombre, la dirección, el ID fiscal y el logotipo que aparecen en sus documentos. Todo lo demás es una pestaña de **Configuración**:

| Pestaña | Para qué sirve |
| --- | --- |
| Localización | El idioma de la aplicación |
| Diseño de documentos | El aspecto de las facturas y los pedidos: logotipo, colores, cuenta bancaria, firma y términos |
| Numeración de documentos | Cómo se forman los números de facturas y pedidos, por ejemplo INV-001/2026 |
| Tipos de cambio | El valor de otras monedas, si compra o vende en moneda extranjera |
| Región e impuestos | País, moneda y tasas de impuestos. La región ya no se puede cambiar después del primer documento |
| Facturación electrónica | Sus datos para los archivos de factura electrónica Peppol. La aplicación crea el archivo, pero no lo envía |
| Correo | Su propio servidor de correo, para enviar documentos desde la aplicación |
| Módulos | Active o desactive partes de la aplicación |
| Empresas | Gestione varias empresas en una sola aplicación, cada una con sus propios libros |

### Usuarios

Abra **Configuración**, haga clic en **Usuarios** y después en **Nuevo usuario**. Dé a cada persona su propia cuenta, para poder ver quién hizo cada cosa.

| Rol | Qué puede hacer |
| --- | --- |
| Usuario | El trabajo diario, como ventas, compras e inventario |
| Administrador | Todo, incluidos los usuarios, la configuración, las copias de seguridad y las aprobaciones |

Cuando alguien deje la empresa, desactive su cuenta. Su historial se conserva.

### Respaldo

La aplicación hace una copia de seguridad cada noche y conserva las 7 más recientes. Haga clic en **Respaldar ahora** antes de un cambio importante, como una importación.

Esas copias están en el mismo equipo, así que no sirven si este se daña o se lo roban. En **Copia automática a Google Drive / OneDrive**, haga clic en **Configurar** para guardar una copia cifrada en otro lugar.

> [!WARNING]
> Anote la contraseña de recuperación de la copia cifrada. La necesitará para restaurar los datos en un equipo nuevo. Al restaurar se reemplaza todo lo introducido desde esa copia de seguridad.

### Registro de auditoría y Papelera

**Registro de auditoría** muestra quién creó, cambió o eliminó algo, y cuándo. Nadie puede editarlo. **Papelera** permite a un administrador recuperar artículos, clientes, proveedores y borradores eliminados.

## Problemas frecuentes

Presione primero **F1**: explica la página en la que está y puede guiarle por ella.

| Problema | Qué hacer |
| --- | --- |
| Windows muestra una advertencia sobre el instalador | El instalador aún no está firmado. Continúe solo si recibió el archivo de CodeWorks |
| Una página de esta guía no está en su menú | Pida a un administrador que la active en **Configuración > Módulos**. Nómina y las páginas de Sistema son solo para administradores |
| El inventario no cambió después de una compra o una venta | El documento sigue siendo un borrador. Ábralo y haga clic en **Contabilizar** |
| No puede editar una factura de venta o de proveedor | Ya está contabilizada. Anúlela, o use una nota de crédito o una devolución |
| No puede anular una factura | Anule primero sus pagos y notas de crédito |
| No puede guardar o contabilizar con una fecha anterior | Ese mes está cerrado. Un administrador puede volver a abrirlo en **Contabilidad** |
| Un usuario olvidó su contraseña | Un administrador la restablece en la página **Usuarios** |
| El único administrador olvidó su contraseña | Haga clic en **¿Olvidaste tu contraseña?** en la página de inicio de sesión e introduzca el código de recuperación. Sin código, solo otro administrador puede restablecerla. Compruebe en la página **Usuarios** que tiene un código |
