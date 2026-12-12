// Запускает самую новую версию сервера (bgserver<N>.js). Команда запуска в Render: node start.js
const fs = require('fs');
const num = (n) => parseInt(n.replace(/\D/g, '')) || 0;
const files = fs.readdirSync(__dirname).filter((f) => /^bgserver\d*\.js$/.test(f)).sort((a, b) => num(a) - num(b));
const f = files.pop();
console.log('Запуск', f);
process.env.BG_LAUNCHER = '1';
require('./' + f);
