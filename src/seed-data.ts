// Dados de referência do macro Dragon Field, usados para popular bancos novos
// com uma configuração funcional de exemplo (baseada na config real do TestChar).

export const DRAGON_FIELD_CONFIG = {
  destX: 220,
  destY: 3126,
}

export const DRAGON_FIELD_ROUTE_CONFIG = {
  directionalClicks: {
    xPlus:  { x: 421, y: 283 },
    xMinus: { x: 373, y: 316 },
    yPlus:  { x: 375, y: 278 },
    yMinus: { x: 418, y: 312 },
  },
  directionalActions: {
    xPlus: [
      { type: "MOVE_MOUSE",    x: 404, y: 277 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "MIDDLE_DOWN",   x: 0,   y: 0 },
      { type: "MOVE_MOUSE_BY", x: 0,   y: 0,  dx: -170, ms: 500 },
      { type: "MIDDLE_UP",     x: 0,   y: 0 },
      { type: "PRESS_KEY",     x: 0,   y: 0,  key: "]" },
    ],
    xMinus: [
      { type: "MOVE_MOUSE",    x: 404, y: 277 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "MIDDLE_DOWN",   x: 0,   y: 0 },
      { type: "MOVE_MOUSE_BY", x: 0,   y: 0,  dx: 470, ms: 500 },
      { type: "MIDDLE_UP",     x: 0,   y: 0 },
      { type: "PRESS_KEY",     x: 0,   y: 0,  key: "]" },
    ],
    yPlus: [
      { type: "MOVE_MOUSE",    x: 404, y: 277 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "MIDDLE_DOWN",   x: 0,   y: 0 },
      { type: "MOVE_MOUSE_BY", x: 0,   y: 0,  dx: 170, ms: 500 },
      { type: "MIDDLE_UP",     x: 0,   y: 0 },
      { type: "PRESS_KEY",     x: 0,   y: 0,  key: "]" },
    ],
    yMinus: [
      { type: "MOVE_MOUSE",    x: 404, y: 277 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "WAIT",          x: 0,   y: 0,  ms: 200 },
      { type: "MIDDLE_DOWN",   x: 0,   y: 0 },
      { type: "MOVE_MOUSE_BY", x: 0,   y: 0,  dx: -470, ms: 500 },
      { type: "MIDDLE_UP",     x: 0,   y: 0 },
      { type: "PRESS_KEY",     x: 0,   y: 0,  key: "]" },
    ],
  },
  waypoints: [
    { axis: "X", target: 2495, hasTolerance: true,  tolerance: 5,  direction: "" },
    { axis: "Y", target: 1709, hasTolerance: true,  tolerance: 2,  direction: "" },
    { axis: "X", target: 2480, hasTolerance: true,  tolerance: 4,  direction: "" },
    { axis: "Y", target: 1648, hasTolerance: true,  tolerance: 5 },
    { axis: "X", target: 2501, hasTolerance: true,  tolerance: 3 },
    { axis: "X", target: 2501, hasTolerance: false, tolerance: 20 },
    { axis: "Y", target: 1645, hasTolerance: true,  tolerance: 2 },
    { axis: "Y", target: 1645, hasTolerance: false, tolerance: 20 },
    {
      type: "action",
      actions: [
        { type: "MOVE_MOUSE",  x: 208, y: 264 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "LEFT_CLICK",  x: 0,   y: 0 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "MOVE_MOUSE",  x: 159, y: 102 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "LEFT_CLICK",  x: 0,   y: 0 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "LEFT_CLICK",  x: 0,   y: 0 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "LEFT_CLICK",  x: 0,   y: 0 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "MOVE_MOUSE",  x: 315, y: 433 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "LEFT_CLICK",  x: 0,   y: 0 },
        { type: "WAIT",        x: 0,   y: 0 },
        { type: "PRESS_KEY",   x: 0,   y: 0, key: "Y" },
        { type: "WAIT",        x: 0,   y: 0, ms: 2000 },
      ],
    },
  ],
  ligarMacro: [
    {
      type: "CLICK_UNTIL_IMAGE", x: 136, y: 558,
      templateName: "template_1780610186354.png",
      region: { x: 152, y: 504, w: 50, h: 54 },
      moveAfterX: 182, moveAfterY: 578,
    },
    {
      type: "CLICK_UNTIL_IMAGE", x: 262, y: 531,
      templateName: "template_1780612081728.png",
      region: { x: 245, y: 510, w: 43, h: 43 },
      moveAfterX: 179, moveAfterY: 580,
    },
    {
      type: "CLICK_UNTIL_IMAGE", x: 174, y: 532,
      templateName: "template_1780615111759.png",
      region: { x: 155, y: 510, w: 46, h: 44 },
      moveAfterX: 183, moveAfterY: 581,
    },
  ],
  desligarMacro: [
    {
      type: "CLICK_UNTIL_IMAGE", x: 173, y: 528,
      templateName: "template_1780610186354.png",
      region: { x: 156, y: 513, w: 44, h: 41 },
      moveAfterX: 180, moveAfterY: 576,
    },
    {
      type: "CLICK_UNTIL_IMAGE", x: 262, y: 530,
      templateName: "template_1780612313660.png",
      region: { x: 247, y: 511, w: 39, h: 45 },
      moveAfterX: 180, moveAfterY: 581,
    },
  ],
}
