// Copia os dados do SQLite de desenvolvimento para o PostgreSQL apontado por DATABASE_URL.
// Uso: npm run db:migrar            (origem: DB_STORAGE ou ./data/manatrade.sqlite)
//      npm run db:migrar -- --forcar (apaga os dados que já existem no Postgres antes de copiar)
//
// - Mantém os ids, então as chaves estrangeiras continuam valendo.
// - Hooks desligados: senhas não são hasheadas de novo e nenhuma notificação é gerada.
// - Tudo numa transação: se algo falhar, o Postgres fica como estava.
// - Colunas antigas do SQLite que não existem mais nos models são ignoradas.
const path = require('path');
const { Sequelize, DataTypes } = require('sequelize');
const { sequelize: destino } = require('../models');
const atualizarEsquema = require('./atualizarEsquema');

const forcar = process.argv.includes('--forcar');

// Ordena os models para que cada tabela venha depois das tabelas que ela referencia.
function ordenarPorDependencia(models) {
  const porTabela = new Map(models.map((m) => [m.getTableName(), m]));
  const ordem = [];
  const visitados = new Set();
  function visitar(model) {
    const tabela = model.getTableName();
    if (visitados.has(tabela)) return;
    visitados.add(tabela);
    for (const atributo of Object.values(model.rawAttributes)) {
      const ref = atributo.references && atributo.references.model;
      const nome = ref && (typeof ref === 'string' ? ref : ref.tableName);
      if (nome && nome !== tabela && porTabela.has(nome)) visitar(porTabela.get(nome));
    }
    ordem.push(model);
  }
  models.forEach(visitar);
  return ordem;
}

// Converte uma linha crua do SQLite nos valores que o model espera.
function converterLinha(model, linha) {
  const registro = {};
  for (const [nome, atributo] of Object.entries(model.rawAttributes)) {
    if (atributo.type instanceof DataTypes.VIRTUAL || !(atributo.field in linha)) continue;
    let valor = linha[atributo.field];
    if (valor !== null && valor !== undefined) {
      if (atributo.type instanceof DataTypes.BOOLEAN) valor = Boolean(Number(valor));
      else if (atributo.type instanceof DataTypes.JSON && typeof valor === 'string') valor = JSON.parse(valor);
      else if (atributo.type instanceof DataTypes.DATE) {
        const data = new Date(valor);
        if (Number.isNaN(data.getTime())) throw new Error(`Data inválida em ${model.getTableName()}.${atributo.field}: ${valor}`);
        valor = data;
      }
    }
    registro[nome] = valor;
  }
  return registro;
}

async function migrar() {
  if (destino.getDialect() !== 'postgres') {
    throw new Error('DATABASE_URL não está definida (ou é inválida): o destino precisa ser o PostgreSQL.');
  }
  const arquivo = path.resolve(__dirname, '..', '..', process.env.DB_STORAGE || './data/manatrade.sqlite');
  const origem = new Sequelize({ dialect: 'sqlite', storage: arquivo, logging: false });

  try {
    await origem.authenticate();
    await destino.authenticate();
    await atualizarEsquema(destino);

    const models = ordenarPorDependencia(Object.values(destino.models));
    const [tabelasOrigem] = await origem.query("SELECT name FROM sqlite_master WHERE type = 'table'");
    const existentes = new Set(tabelasOrigem.map((t) => t.name));

    const ocupadas = [];
    for (const model of models) {
      if (await model.count()) ocupadas.push(model.getTableName());
    }
    if (ocupadas.length && !forcar) {
      throw new Error(`O Postgres já tem dados em: ${ocupadas.join(', ')}. Use --forcar para apagá-los e copiar de novo.`);
    }

    await destino.transaction(async (transaction) => {
      if (ocupadas.length) {
        const tabelas = models.map((m) => `"${m.getTableName()}"`).join(', ');
        await destino.query(`TRUNCATE ${tabelas} RESTART IDENTITY CASCADE`, { transaction });
      }

      for (const model of models) {
        const tabela = model.getTableName();
        if (!existentes.has(tabela)) {
          console.log(`${tabela}: não existe no SQLite, pulando`);
          continue;
        }
        const [linhas] = await origem.query(`SELECT * FROM "${tabela}"`);
        if (linhas.length) {
          await model.bulkCreate(linhas.map((l) => converterLinha(model, l)), {
            transaction, hooks: false, validate: false,
          });
        }
        // Os ids foram copiados à mão: acerta a sequência para os próximos inserts.
        if (model.rawAttributes.id && model.rawAttributes.id.autoIncrement) {
          await destino.query(
            `SELECT setval(pg_get_serial_sequence('"${tabela}"', 'id'), COALESCE((SELECT MAX(id) FROM "${tabela}"), 0) + 1, false)`,
            { transaction },
          );
        }
        console.log(`${tabela}: ${linhas.length} registro(s)`);
      }
    });
  } finally {
    await origem.close();
  }
}

if (require.main === module) {
  migrar()
    .then(() => console.log('Migração concluída.'))
    .catch((erro) => { console.error(`Erro: ${erro.message}`); process.exitCode = 1; })
    .finally(() => destino.close());
}

module.exports = migrar;
