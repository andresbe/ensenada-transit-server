# Unidades detenidas fuera del recorrido
El mapa de pasajeros, los conteos y las estimaciones de llegada usan el mismo filtro público. Una unidad se excluye cuando reporta durante al menos cinco minutos fuera del recorrido (según el umbral de 150 m del backend), con desplazamiento de hasta 35 m respecto al primer punto detenido y velocidad de hasta 0.7 m/s cuando el GPS la suministra. Una interrupción superior a 90 s reinicia la detección; no se infiere inmovilidad a partir de una muestra antigua. Una unidad detenida en el recorrido sigue visible. Una vez excluida, vuelve a aparecer al reportar de nuevo en el recorrido con una lectura utilizable.

La decisión viaja con la ubicación vigente en Redis y no cambia el historial, el panel de operación ni la validación de abordajes. Al desplegar, el API y los procesos que publican posiciones Teltonika y Ruptela deben usar la misma versión para que todos apliquen la regla.

Prueba de integración con una instancia Redis local aislada:

```sh
npm run build
TEST_PASSENGER_REDIS_URL=redis://127.0.0.1:6379 node --test tests/passenger-visibility-redis.test.js
```
