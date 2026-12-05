// Testes unitários dos middlewares: chamados direto, com req/res falsos, para cobrir os casos de borda
// (token vencido, usuário apagado, id inválido, _method, cookie de flash corrompido, respostas de erro).
// Os testes de rota (auth, perfis, web) cobrem o uso normal. Rodar: npm test
process.env.NODE_ENV = 'test';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { sequelize, Usuario, Loja, Chamado } = require('../src/models');
const { autenticar, autorizar, exigirLojaAprovada } = require('../src/middlewares/autenticacao');
const { carregar, regras, qualquer } = require('../src/middlewares/permissoes');
const { naoEncontrado, tratarErros } = require('../src/middlewares/erros');
const { flash, metodoDoFormulario } = require('../src/middlewares/web');
const { gerarToken } = require('../src/services/token');
const auth = require('../src/config/auth');
const HttpError = require('../src/utils/HttpError');

let ana; let bia; let admin; let dono; let chamadoDaAna;

// res falso: guarda o que o middleware fez com a resposta.
function respostaFalsa() {
  const res = {
    locals: {}, statusCode: 200, cookies: {}, limpos: [],
    status(codigo) { this.statusCode = codigo; return this; },
    json(corpo) { this.corpo = corpo; return this; },
    render(view, dados) { this.view = view; this.dados = dados; return this; },
    redirect(url) { this.redirecionou = url; return this; },
    cookie(nome, valor) { this.cookies[nome] = valor; return this; },
    clearCookie(nome) { this.limpos.push(nome); return this; },
  };
  return res;
}

// Roda um middleware e devolve o que ele passou para next() (undefined = seguiu sem erro).
async function rodar(middleware, req, res = respostaFalsa()) {
  let recebido = 'next não chamado';
  await middleware(req, res, (erro) => { recebido = erro; });
  return { erro: recebido, req, res };
}

const comToken = (token) => ({ headers: { authorization: `Bearer ${token}` } });

before(async () => {
  await sequelize.sync({ force: true });
  ana = await Usuario.create({ nome: 'Ana', email: 'ana@teste.dev', senha: 'segredo1' });
  bia = await Usuario.create({ nome: 'Bia', email: 'bia@teste.dev', senha: 'segredo1' });
  admin = await Usuario.create({ nome: 'Admin', email: 'admin@teste.dev', senha: 'segredo1', perfil: 'admin' });
  dono = await Usuario.create({ nome: 'Dono', email: 'dono@teste.dev', senha: 'segredo1', perfil: 'loja' });
  chamadoDaAna = await Chamado.create({ usuario_id: ana.id, assunto: 'Ajuda', mensagem: 'Não consigo entrar' });
});

after(() => sequelize.close());

test('autenticar: token no cabeçalho ou no cookie carrega o usuário em req e nas views', async () => {
  let r = await rodar(autenticar, comToken(gerarToken(ana)));
  assert.equal(r.erro, undefined);
  assert.equal(r.req.usuario.id, ana.id);
  assert.equal(r.res.locals.usuario.id, ana.id);

  // Sem "Bearer", o cabeçalho é ignorado e vale o cookie das páginas web.
  r = await rodar(autenticar, { headers: { authorization: 'Basic abc' }, cookies: { [auth.cookie]: gerarToken(bia) } });
  assert.equal(r.erro, undefined);
  assert.equal(r.req.usuario.id, bia.id);
});

test('autenticar: sem token, token inválido, vencido ou de usuário apagado → 401', async () => {
  const casos = [
    [{ headers: {} }, /Faça login/],
    [{ headers: { authorization: 'Bearer' } }, /Faça login/],
    [comToken('lixo'), /Token inválido/],
    [comToken(jwt.sign({}, 'outro-segredo', { subject: String(ana.id) })), /Token inválido/],
    [comToken(jwt.sign({}, auth.segredo, { subject: String(ana.id), expiresIn: -10 })), /Sessão expirada/],
  ];
  for (const [req, mensagem] of casos) {
    const { erro } = await rodar(autenticar, req);
    assert.equal(erro.status, 401);
    assert.match(erro.message, mensagem);
  }

  const temp = await Usuario.create({ nome: 'Temp', email: 'temp@teste.dev', senha: 'segredo1' });
  const token = gerarToken(temp);
  await temp.destroy();
  const { erro } = await rodar(autenticar, comToken(token));
  assert.equal(erro.status, 401);
  assert.match(erro.message, /Usuário não encontrado/);
});

test('autorizar e exigirLojaAprovada', async () => {
  assert.equal((await rodar(autorizar('admin'), {})).erro.status, 401, 'sem autenticar antes');
  assert.equal((await rodar(autorizar('admin', 'loja'), { usuario: admin })).erro, undefined);
  assert.equal((await rodar(autorizar('admin'), { usuario: ana })).erro.status, 403);

  let r = await rodar(exigirLojaAprovada, { usuario: { loja: null } });
  assert.equal(r.erro.status, 403);
  assert.match(r.erro.message, /Cadastre os dados da sua loja/);

  const loja = await Loja.create({ usuario_id: dono.id, nome: 'Loja Teste', endereco: 'Rua 1' });
  r = await rodar(exigirLojaAprovada, { usuario: { loja } });
  assert.match(r.erro.message, /aguarda aprovação/);

  await loja.update({ aprovada: true });
  r = await rodar(exigirLojaAprovada, { usuario: { loja } });
  assert.equal(r.erro, undefined);
  assert.equal(r.req.loja.id, loja.id);
});

test('carregar: id inválido, inexistente ou de outra pessoa dão o mesmo 404', async () => {
  const doChamado = carregar(Chamado, { nome: 'Chamado' });
  for (const id of ['abc', '0', '-1', '1.5', '99999']) {
    const { erro } = await rodar(doChamado, { params: { id }, usuario: ana });
    assert.equal(erro.status, 404, `id ${id}`);
    assert.equal(erro.message, 'Chamado não encontrado.');
  }
  const deOutro = await rodar(doChamado, { params: { id: String(chamadoDaAna.id) }, usuario: bia });
  assert.equal(deOutro.erro.message, 'Chamado não encontrado.', 'não revela que o id existe');

  for (const usuario of [ana, admin]) {
    const r = await rodar(doChamado, { params: { id: String(chamadoDaAna.id) }, usuario });
    assert.equal(r.erro, undefined);
    assert.equal(r.req.registro.id, chamadoDaAna.id);
  }

  // Outro parâmetro da rota e regra própria.
  const soDono = carregar(Chamado, { param: 'chamadoId', pode: regras.dono });
  assert.equal((await rodar(soDono, { params: { chamadoId: String(chamadoDaAna.id) }, usuario: admin })).erro.status, 404);
  assert.equal((await rodar(soDono, { params: { chamadoId: String(chamadoDaAna.id) }, usuario: ana })).erro, undefined);
});

test('regras: dono, daMinhaLoja e qualquer(...)', () => {
  const registro = { usuario_id: ana.id, loja_id: 7 };
  assert.equal(regras.dono(ana, registro), true);
  assert.equal(regras.dono(bia, registro), false);
  assert.equal(regras.daMinhaLoja({ loja: { id: 7 } }, registro), true);
  assert.equal(regras.daMinhaLoja({ loja: null }, registro), false);
  const participa = qualquer(regras.dono, regras.daMinhaLoja);
  assert.equal(participa({ id: -1, loja: { id: 7 } }, registro), true);
  assert.equal(participa(bia, registro), false);
});

test('metodoDoFormulario: só POST vira PATCH/PUT/DELETE', async () => {
  let r = await rodar(metodoDoFormulario, { method: 'POST', body: { _method: 'delete', nome: 'x' } });
  assert.equal(r.req.method, 'DELETE');
  assert.deepEqual(r.req.body, { nome: 'x' });

  r = await rodar(metodoDoFormulario, { method: 'POST', body: { _method: 'GET' } });
  assert.equal(r.req.method, 'POST', 'POST não vira GET');
  r = await rodar(metodoDoFormulario, { method: 'GET', body: { _method: 'DELETE' } });
  assert.equal(r.req.method, 'GET');
  r = await rodar(metodoDoFormulario, { method: 'POST' });
  assert.equal(r.req.method, 'POST', 'sem corpo não quebra');
});

test('flash: lê e apaga a mensagem; cookie corrompido é ignorado', async () => {
  let r = await rodar(flash, { cookies: { flash: JSON.stringify({ tipo: 'ok', texto: 'Salvo.' }) } });
  assert.deepEqual(r.res.locals.flash, { tipo: 'ok', texto: 'Salvo.' });
  assert.deepEqual(r.res.limpos, ['flash']);

  r = await rodar(flash, { cookies: { flash: '{quebrado' } });
  assert.equal(r.erro, undefined);
  assert.equal(r.res.locals.flash, undefined);
  assert.deepEqual(r.res.limpos, ['flash']);

  r.res.flash('erro', 'Falhou.');
  assert.deepEqual(JSON.parse(r.res.cookies.flash), { tipo: 'erro', texto: 'Falhou.' });
});

test('erros: API responde JSON; erro inesperado não vaza a mensagem interna', async () => {
  const req = { method: 'GET', originalUrl: '/api/x' };
  let res = respostaFalsa();
  tratarErros(new HttpError(422, 'Dados ruins.', [{ campo: 'nome' }]), req, res);
  assert.equal(res.statusCode, 422);
  assert.deepEqual(res.corpo, { erro: 'Dados ruins.', detalhes: [{ campo: 'nome' }] });

  const consoleError = console.error;
  console.error = () => {};
  res = respostaFalsa();
  try {
    tratarErros(new Error('senha do banco: 123'), req, res);
  } finally {
    console.error = consoleError;
  }
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.corpo, { erro: 'Erro interno do servidor.' });

  const { erro } = await rodar(naoEncontrado, { method: 'DELETE', originalUrl: '/api/nada' });
  assert.equal(erro.status, 404);
  assert.equal(erro.message, 'Rota não encontrada: DELETE /api/nada');
});

test('erros: páginas redirecionam (401 e formulário) ou mostram a view de erro', () => {
  const pagina = (extra) => ({ paginaWeb: true, method: 'GET', get: () => undefined, ...extra });

  let res = respostaFalsa();
  res.flash = (tipo, texto) => { res.mensagem = texto; };
  tratarErros(new HttpError(401, 'Faça login.'), pagina(), res);
  assert.equal(res.redirecionou, '/login');
  assert.deepEqual(res.limpos, [auth.cookie]);
  assert.equal(res.mensagem, 'Faça login.');

  // Formulário com erro volta para a página de origem, mas só se ela for deste site.
  const postVindoDe = (referer) => pagina({
    method: 'POST',
    get: (cabecalho) => ({ referer, host: 'localhost:3001' }[cabecalho.toLowerCase()]),
  });
  const voltouPara = (referer) => {
    res = respostaFalsa();
    res.flash = () => {};
    tratarErros(new HttpError(409, 'Já existe.'), postVindoDe(referer), res);
    return res.redirecionou;
  };
  assert.equal(voltouPara('http://localhost:3001/decks/3?aba=cartas'), '/decks/3?aba=cartas');
  assert.equal(voltouPara('https://site-malicioso.com/decks/3'), '/', 'não redireciona para fora');
  assert.equal(voltouPara(undefined), '/');
  assert.equal(voltouPara('lixo'), '/');

  res = respostaFalsa();
  tratarErros(new HttpError(404, 'Deck não encontrado.'), pagina(), res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.view, 'erro');
  assert.equal(res.dados.mensagem, 'Deck não encontrado.');
});
