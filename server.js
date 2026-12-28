const express = require('express');
const cors = require('cors');
require('dotenv').config();
const jwt = require('jsonwebtoken'); // faltava aqui se você usa jwt.sign no server.js
const pool = require('./db');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const exigirAdmin = require('./middleware/authAdmin');


const app = express();


// Permite comunicação do seu Front-end com o Back-end
app.use(cors());

// Permite o servidor entender JSON (O "óleo no motor")
app.use(express.json());


// Exemplo mais suave: R$ 5,00 até 3 km + R$ 1,50 por km extra
function calcularTaxaPorKm(distanciaKm, raioMaxKm = 10) {
  if (!Number.isFinite(distanciaKm) || distanciaKm <= 0 || distanciaKm > raioMaxKm) {
    return null;
  }
  if (distanciaKm <= 3.0) return 5.0;

  const kmExtras = Math.ceil(distanciaKm - 3.0);
  const total = 5.0 + kmExtras * 1.5;
  return Number(total.toFixed(2));
}


// Função auxiliar fora da rota (coloque acima de app.post('/api/calcular-entrega', ...))
async function buscarCoordenadasNominatim(tentativas) {
  for (const consulta of tentativas) {
    if (!consulta) continue;

    const urlGeo =
      'https://nominatim.openstreetmap.org/search' +
      `?format=json&limit=1&countrycodes=br&q=${encodeURIComponent(consulta)}`;

    const respGeo = await fetch(urlGeo, {
      headers: { 'User-Agent': 'SkewersOrderApp/1.0' }
    });
    const listaGeo = await respGeo.json();

    if (Array.isArray(listaGeo) && listaGeo.length > 0) {
      return listaGeo[0];
    }
  }
  return null;
}

// Rota para calcular taxa de entrega por distância
app.post('/api/calcular-entrega', async (req, res) => {
  try {
    const { cep, rua, numero, bairro, cidade } = req.body;
    const lojaLat = Number(process.env.LOJA_LAT);
    const lojaLng = Number(process.env.LOJA_LNG);

    if (!lojaLat || !lojaLng) {
      return res.status(500).json({
        erro: 'Coordenadas da loja não configuradas.'
      });
    }

    const ruaDigitada = (rua || '').trim();
    let logradouro = ruaDigitada;
    let localidade = (cidade || 'Recife').trim();
    let uf = 'PE';

    // 1. Consulta ViaCEP se houver CEP com 8 dígitos
    const cepLimpo = String(cep || '').replace(/\D/g, '');
    if (cepLimpo.length === 8) {
      const respCep = await fetch(
        `https://viacep.com.br/ws/${cepLimpo}/json/`
      );
      const dadosCep = await respCep.json();
      if (!dadosCep.erro) {
        logradouro = dadosCep.logradouro || logradouro;
        localidade = dadosCep.localidade || localidade;
        uf = dadosCep.uf || uf;
      }
    }

    if (!logradouro) {
      return res.status(400).json({
        erro: 'Informe um CEP válido ou o nome da rua.'
      });
    }

    // 2. Converte endereço em coordenadas via Nominatim (com fallback em cascata)
    const montarConsulta = (nomeRua, comNumero) =>
      [nomeRua, comNumero ? numero : '', bairro, localidade, uf, 'Brasil']
        .map((p) => String(p || '').trim())
        .filter(Boolean)
        .join(', ');

    const tentativas = [
      montarConsulta(logradouro, true),
      montarConsulta(logradouro, false)
    ];

    // Se o ViaCEP alterou o nome da rua e o usuário digitou outra, tenta também a digitada
    if (ruaDigitada && ruaDigitada !== logradouro) {
      tentativas.push(montarConsulta(ruaDigitada, true));
      tentativas.push(montarConsulta(ruaDigitada, false));
    }

    const geoEncontrado = await buscarCoordenadasNominatim(tentativas);

    if (!geoEncontrado) {
      return res.status(404).json({
        erro: 'Endereço não encontrado. Confira CEP e rua.'
      });
    }

    const cliLat = Number(geoEncontrado.lat);
    const cliLng = Number(geoEncontrado.lon);

    // 3. Mede distância real de rua via OSRM gratuito
    let distanciaKm = null;
    try {
      const urlRota =
        'https://router.project-osrm.org/route/v1/driving/' +
        `${lojaLng},${lojaLat};${cliLng},${cliLat}?overview=false`;
      const respRota = await fetch(urlRota);
      const dadosRota = await respRota.json();
      if (
        dadosRota.code === 'Ok' &&
        dadosRota.routes &&
        dadosRota.routes[0]
      ) {
        distanciaKm = dadosRota.routes[0].distance / 1000;
      }
    } catch (_) {
      // Usa o cálculo matemático se o OSRM oscilar
    }

    if (distanciaKm === null) {
      distanciaKm = distanciaHaversineKm(
        lojaLat,
        lojaLng,
        cliLat,
        cliLng
      );
    }

    // 4. Valida distância e aplica limite máximo (RAIO_MAX_KM)
    const raioMaxKm = Number(process.env.RAIO_MAX_KM || 10);
    const distanciaNum = Number(distanciaKm);

    if (!Number.isFinite(distanciaNum) || distanciaNum <= 0) {
      return res.status(400).json({
        erro: 'Não foi possível calcular a distância para este endereço.'
      });
    }

    const distanciaFormatada = distanciaNum.toFixed(1);
    const distanciaPtBr = distanciaFormatada.replace('.', ',');

    if (distanciaNum > raioMaxKm) {
      return res.status(400).json({
        erro: `Entrega inviável: distância de ${distanciaPtBr} km acima do limite de ${raioMaxKm} km.`
      });
    }

    const taxaEntrega = calcularTaxaPorKm(distanciaNum, raioMaxKm);
    if (taxaEntrega === null) {
      return res.status(400).json({
        erro: `Entrega inviável: distância de ${distanciaPtBr} km fora da área.`
      });
    }

    return res.json({
      distanciaKm: Number(distanciaFormatada),
      taxaEntrega,
      ruaPreenchida: logradouro,
      cidadePreenchida: localidade,
      enderecoEncontrado: geoEncontrado.display_name || ''
    });
  } catch (erro) {
    console.error('Erro em /api/calcular-entrega:', erro);
    return res.status(500).json({
      erro: 'Erro interno ao calcular a taxa de entrega.'
    });
  }
});


app.get('/api/config-pedido', (req, res) => {
  return res.json({
    whatsappNumber: process.env.WHATSAPP_NUMBER || '',
    pixKey: process.env.PIX_KEY || process.env.CHAVE_PIX || ''
  });
});



// ==========================================
// ROTA 1: BUSCAR CARDÁPIO (BLINDADA COM TENANT_ID)
// ==========================================
app.get('/api/cardapio', async (req, res) => {
  const tenantId = req.query.usuario;

  try {
    const query = `
      SELECT * FROM produtos 
      WHERE tenant_id = $1 
      ORDER BY categoria, id;
    `;
    const { rows } = await pool.query(query, [tenantId]);
    res.json({ produtos: rows });

  } catch (error) {
    console.error("Erro ao buscar cardápio:", error);
    res.status(500).json({ error: 'Erro ao buscar produtos' });
  }
});

// ==========================================
// ROTA 2: Salvar o pedido E os itens do carrinho (Com Transação)
// ==========================================
app.post('/api/pedidos', async (req, res) => {
  const { tenantId, clienteNome, total, tipoEntrega, carrinho } = req.body;

  if (!Array.isArray(carrinho) || carrinho.length === 0) {
    return res.status(400).json({ erro: 'Carrinho vazio ou inválido.' });
  }

  const totalNum = Number(total);
  if (!Number.isFinite(totalNum) || totalNum <= 0) {
    return res.status(400).json({ erro: 'Total do pedido inválido.' });
  }

  const somaItens = carrinho.reduce((acc, item) => {
    const qtd = Number(item.quantidade) || 0;
    const preco = Number(item.preco) || 0;
    return acc + qtd * preco;
  }, 0);

  const tipoNorm = String(tipoEntrega || '').toLowerCase().trim();
  const ehEntrega = tipoNorm === 'entrega' || tipoNorm === 'entregar';

  if (ehEntrega && totalNum <= somaItens) {
    return res.status(400).json({
      erro: 'Taxa de entrega ausente ou inválida para pedido de entrega.'
    });
  }

  const idDoNovoPedido = crypto.randomUUID();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const queryPedido = `
      INSERT INTO pedidos (id, tenant_id, cliente_nome, total, tipo_entrega) 
      VALUES ($1, $2, $3, $4, $5) RETURNING *;
    `;
    const valPedido = [idDoNovoPedido, tenantId, clienteNome, totalNum, tipoEntrega];
    const resultadoPedido = await client.query(queryPedido, valPedido);

    const queryItem = `
      INSERT INTO itens_pedido 
      (pedido_id, produto_id, quantidade, preco_unitario) 
      VALUES ($1, $2, $3, $4)
    `;

    for (let item of carrinho) {
      const valItem = [idDoNovoPedido, item.id, item.quantidade, item.preco];
      await client.query(queryItem, valItem);

      const queryBaixa = `
        UPDATE produtos
        SET estoque = GREATEST(estoque - $1, 0)
        WHERE id = $2
      `;
      await client.query(queryBaixa, [item.quantidade, item.id]);
    }

    await client.query('COMMIT');

    return res.status(201).json({
      mensagem: "Pedido e Itens salvos com sucesso!",
      id: idDoNovoPedido,
      pedido: resultadoPedido.rows[0]
    });

  } catch (erro) {
    await client.query('ROLLBACK');
    console.error("Erro na transação. Tudo desfeito:", erro);
    return res.status(500).json({ erro: "Falha ao gravar pedido completo" });

  } finally {
    client.release();
  }
});


// ==========================================
// 3. ROTAS DE ADMINISTRAÇÃO (Gerente)
// ==========================================

// Diagnóstico do login (aparece no terminal / logs do servidor)
console.log('Diagnóstico do login:', {
  adminUserConfigurado: Boolean(process.env.ADMIN_USER),
  adminPassHashConfigurado: Boolean(process.env.ADMIN_PASS_HASH),
  jwtSecretConfigurado: Boolean(process.env.JWT_SECRET)
});

// Rota de login admin
app.post('/admin/login', async (req, res) => {
  const { usuario, senha } = req.body || {};

  const userCerto = process.env.ADMIN_USER;
  const hashCerto = process.env.ADMIN_PASS_HASH;

  if (!process.env.JWT_SECRET || !userCerto || !hashCerto) {
    console.error('Variáveis de autenticação ausentes no ambiente.');
    return res.status(500).json({ erro: 'Erro de configuração de autenticação.' });
  }

  if (typeof usuario !== 'string' || typeof senha !== 'string') {
    return res.status(400).json({ erro: 'Informe usuário e senha.' });
  }

  if (usuario !== userCerto) {
    return res.status(401).json({ erro: 'Usuário incorreto' });
  }

  try {
    const senhaValida = await bcrypt.compare(senha, hashCerto);

    if (!senhaValida) {
      return res.status(401).json({ erro: 'Senha incorreta' });
    }

    const token = jwt.sign(
      { role: 'admin', usuario },
      process.env.JWT_SECRET,
      { expiresIn: '12h' }
    );

    return res.json({
      mensagem: 'Acesso liberado!',
      token
    });
  } catch (erro) {
    console.error('Erro na verificação do Hash:', erro);
    return res.status(500).json({ erro: 'Erro interno no servidor' });
  }
});

// ==========================================
// ROTA 3: RELATÓRIO DO GRÁFICO (TOP 7)
// ==========================================
app.get('/api/relatorios/top5/:tenantId', async (req, res) => {
  const { tenantId } = req.params;
  try {
    const query = `
      SELECT p.nome as nome, SUM(i.quantidade) as total_vendido
      FROM itens_pedido i
      JOIN produtos p ON i.produto_id = p.id
      WHERE p.tenant_id = $1
      GROUP BY p.nome
      ORDER BY total_vendido DESC
      LIMIT 7; -- AQUI ESTÁ A MUDANÇA (De 5 para 7)
    `;
    const { rows } = await pool.query(query, [tenantId]);
    res.json(rows);
  } catch (error) {
    console.error("Erro ao gerar relatório:", error);
    res.status(500).json({ error: 'Erro ao buscar dados do gráfico' });
  }
});

// ROTA 2: Atualizar disponibilidade
app.post('/admin/atualizar', async (req, res) => {
  const { usuario, senha, idProduto, disponivel } = req.body;



  const userCerto = process.env.ADMIN_USER;
  const hashCerto = process.env.ADMIN_PASS_HASH;

  // Passo 1: Verifica o usuário. Se estiver errado, já barra aqui.
  if (usuario !== userCerto) {
    return res.status(401).json({
      erro: 'Usuário incorreto'
    });
  }

  try {
    // 2. O bcrypt cruza a senha digitada com o Hash do .env
    const senhaValida = await bcrypt.compare(senha, hashCerto);

    // Se a senha não bater, bloqueia
    if (!senhaValida) {
      return res.status(401).json({ erro: 'Senha incorreta!' });
    }

    // 3. Acesso liberado! Altera o item no banco de dados
    const query = `
      UPDATE produtos 
      SET disponivel = $1 
      WHERE id = $2
    `;
    await pool.query(query, [disponivel, idProduto]);

    return res.json({ mensagem: 'Atualizado com sucesso!' });

  } catch (erro) {
    console.error('Erro na atualização:', erro);
    return res.status(500).json({ erro: 'Erro ao atualizar item' });
  }
});

// ROTA: Salvar alterações em lote (Status + Estoque)
app.post('/admin/atualizar-lote', async (req, res) => {
  const {
    usuario,
    senha,
    produtos,
    listaProdutos
  } = req.body;

  // Aceita tanto 'produtos' quanto 'listaProdutos'
  const listaFinal = produtos || listaProdutos;

  const userCerto = process.env.ADMIN_USER;
  const hashCerto = process.env.ADMIN_PASS_HASH;

  if (usuario !== userCerto) {
    return res.status(401).json({ erro: 'Usuário incorreto!' });
  }

  if (!Array.isArray(listaFinal)) {
    return res.status(400).json({
      erro: 'Lista de produtos não enviada.'
    });
  }

  try {
    const senhaValida = await bcrypt.compare(senha, hashCerto);
    if (!senhaValida) {
      return res.status(401).json({ erro: 'Senha incorreta!' });
    }

    for (let item of listaFinal) {
      const query = `
        UPDATE produtos
        SET disponivel = $1,
            estoque = COALESCE($2, estoque)
        WHERE id = $3
      `;
      await pool.query(query, [
        item.disponivel,
        item.estoque,
        item.id
      ]);
    }

    return res.json({ mensagem: 'Cardápio salvo com sucesso!' });

  } catch (erro) {
    console.error('Erro ao salvar lote:', erro);
    return res.status(500).json({ erro: 'Erro ao salvar' });
  }
});

// ROTA: Salvar alterações em lote (Status + Estoque)
app.post('/admin/atualizar-lote', async (req, res) => {
  const { usuario, senha, listaProdutos } = req.body;

  const userCerto = process.env.ADMIN_USER;
  const hashCerto = process.env.ADMIN_PASS_HASH;

  if (usuario !== userCerto) {
    return res.status(401).json({ erro: 'Usuário incorreto!' });
  }

  try {
    const senhaValida = await bcrypt.compare(senha, hashCerto);
    if (!senhaValida) {
      return res.status(401).json({ erro: 'Senha incorreta!' });
    }

    for (let item of listaProdutos) {
      const query = `
        UPDATE produtos
        SET disponivel = $1,
            estoque = COALESCE($2, estoque)
        WHERE id = $3
      `;
      await pool.query(query, [
        item.disponivel,
        item.estoque,
        item.id
      ]);
    }

    return res.json({ mensagem: 'Cardápio salvo com sucesso!' });

  } catch (erro) {
    console.error('Erro ao salvar lote:', erro);
    return res.status(500).json({ erro: 'Erro ao salvar' });
  }
});

// ROTA: Estornar (Devolver unidades ao estoque)
app.post('/admin/estornar', async (req, res) => {
  const { usuario, senha, itensEstorno } = req.body;

  const userCerto = process.env.ADMIN_USER;
  const hashCerto = process.env.ADMIN_PASS_HASH;

  if (usuario !== userCerto) {
    return res.status(401).json({ erro: 'Usuário incorreto!' });
  }

  if (!Array.isArray(itensEstorno)) {
    return res.status(400).json({
      erro: 'Nenhum item enviado para estorno.'
    });
  }

  try {
    const senhaValida = await bcrypt.compare(senha, hashCerto);
    if (!senhaValida) {
      return res.status(401).json({ erro: 'Senha incorreta!' });
    }

    for (let item of itensEstorno) {
      const qtd = Number(item.quantidade) || 0;
      const query = `
        UPDATE produtos
        SET estoque = COALESCE(estoque, 0) + $1
        WHERE id = $2
      `;
      await pool.query(query, [qtd, item.id]);
    }

    return res.json({
      mensagem: 'Estoque estornado com sucesso!'
    });
  } catch (erro) {
    console.error('Erro ao estornar:', erro);
    return res.status(500).json({ erro: 'Erro ao estornar' });
  }
});


app.post(
  '/api/relatorios/enviar-email',
  exigirAdmin,
  async (req, res) => {
    const {
      inicio,
      fim,
      emailDestino,
      textoRelatorio,
    } = req.body || {};

    const tenantId =
      req.admin?.tenantId ||
      req.body?.tenantId ||
      'default';

    const destino =
      typeof emailDestino === 'string'
        ? emailDestino.trim()
        : '';

    const texto =
      typeof textoRelatorio === 'string'
        ? textoRelatorio.trim()
        : '';

    if (!destino || !texto) {
      return res.status(400).json({
        erro: 'Informe o e-mail e o relatório.',
      });
    }

    if (!process.env.RESEND_API_KEY) {
      return res.status(500).json({
        erro: 'RESEND_API_KEY não configurada.',
      });
    }

    const remetente =
      process.env.RESEND_FROM ||
      'Relatorios <onboarding@resend.dev>';

    const assunto =
      `Relatório de Pedidos ` +
      `(${inicio || 'início'} a ${fim || 'fim'}) ` +
      `- Loja ${tenantId}`;

    try {
      const resp = await fetch(
        'https://api.resend.com/emails',
        {
          method: 'POST',
          headers: {
            Authorization:
              `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: remetente,
            to: [destino],
            subject: assunto,
            text: texto,
          }),
        }
      );

      if (!resp.ok) {
        const detalhe = await resp.text();
        console.error(
          'Erro Resend:',
          resp.status,
          detalhe
        );
        return res.status(502).json({
          erro: 'Falha ao enviar e-mail.',
        });
      }

      const dados = await resp.json().catch(() => ({}));
      return res.json({
        ok: true,
        mensagem: 'Relatório enviado por e-mail!',
        id: dados.id,
      });
    } catch (erro) {
      console.error('Erro na rota de e-mail:', erro);
      return res.status(500).json({
        erro: 'Erro interno ao enviar e-mail.',
      });
    }
  }
);




// ==========================================
// 4. LIGANDO O SERVIDOR
// ==========================================
const PORTA = process.env.PORT || 3000;

app.listen(PORTA, () => {
  console.log(`✅ Servidor rodando lindamente na porta ${PORTA}`);
});

// ==========================================
// ROTA 4: RELATÓRIO DE VENDAS DIÁRIAS
// ==========================================
app.get('/api/relatorios/vendas-diarias/:tenantId', async (req, res) => {
  const { tenantId } = req.params;
  try {
    // ATENÇÃO: Verifique qual é o nome da coluna de data na sua tabela 'pedidos'. 
    // Pode ser 'data_pedido', 'criado_em' ou 'created_at'. Altere abaixo se necessário.
    const query = `
      SELECT DATE(data_pedido) as data_venda, SUM(total) as total_arrecadado
      FROM pedidos
      WHERE tenant_id = $1
      GROUP BY DATE(data_pedido)
      ORDER BY data_venda DESC;
    `;
    const { rows } = await pool.query(query, [tenantId]);
    res.json(rows);
  } catch (error) {
    console.error("Erro ao buscar vendas diárias:", error);
    res.status(500).json({ error: 'Erro ao buscar vendas' });
  }
});


// ==========================================
// ROTA 5: RATEIO POR DATA (DIA OPERACIONAL)
// ==========================================
app.get('/api/relatorios/dia/:tenantId', async (req, res) => {
  const { tenantId } = req.params;
  const { data } = req.query;

  if (!data) {
    return res.status(400).json({ erro: 'Informe a data' });
  }

  try {
    const query = `
      SELECT
        COUNT(*) AS total_pedidos,
        COALESCE(SUM(total), 0) AS faturamento,
        tipo_entrega
      FROM pedidos
      WHERE tenant_id = $1
        AND DATE(
          (data_pedido AT TIME ZONE 'America/Recife')
          - INTERVAL '3 hours'
        ) = $2
      GROUP BY tipo_entrega
    `;
    const { rows } = await pool.query(query, [tenantId, data]);
    return res.json(rows);
  } catch (erro) {
    console.error('Erro ao buscar por data:', erro);
    return res.status(500).json({ erro: 'Erro no banco' });
  }
});

// ==========================================
// ROTA 6: RELATÓRIO POR PERÍODO (DE / ATÉ)
// ==========================================
app.get('/api/relatorios/periodo/:tenantId', async (req, res) => {
  const { tenantId } = req.params;
  const { inicio, fim } = req.query;

  if (!inicio || !fim) {
    return res.status(400).json({ erro: 'Informe as datas' });
  }

  try {
    const query = `
      SELECT
        COUNT(*) AS total_pedidos,
        COALESCE(SUM(total), 0) AS faturamento,
        tipo_entrega
      FROM pedidos
      WHERE tenant_id = $1
        AND DATE(
          (data_pedido AT TIME ZONE 'America/Recife')
          - INTERVAL '3 hours'
        ) BETWEEN $2 AND $3
      GROUP BY tipo_entrega
    `;
    const params = [tenantId, inicio, fim];
    const { rows } = await pool.query(query, params);
    return res.json(rows);
  } catch (erro) {
    console.error('Erro ao buscar período:', erro);
    return res.status(500).json({ erro: 'Erro no banco' });
  }
});

// ==========================================
// ROTA 7: LISTA TODOS OS PEDIDOS DO PERÍODO
// ==========================================
app.get('/api/relatorios/pedidos/:tenantId', async (req, res) => {
  const { tenantId } = req.params;
  const { inicio, fim } = req.query;

  if (!inicio || !fim) {
    return res.status(400).json({ erro: 'Informe inicio e fim' });
  }

  try {
    const sql = `
      SELECT
        p.id,
        p.cliente_nome,
        p.total,
        p.tipo_entrega,
        p.farofa,
        p.vinagrete,
        p.observacoes,
        p.data_pedido AT TIME ZONE 'America/Recife' AS hora_local,
        COALESCE(
          json_agg(
            json_build_object(
              'nome', pr.nome,
              'quantidade', ip.quantidade,
              'preco_unitario', ip.preco_unitario
            )
          ) FILTER (WHERE ip.id IS NOT NULL),
          '[]'
        ) AS itens
      FROM pedidos p
      LEFT JOIN itens_pedido ip ON ip.pedido_id = p.id
      LEFT JOIN produtos pr ON pr.id = ip.produto_id
      WHERE p.tenant_id = $1
        AND DATE(
          (p.data_pedido AT TIME ZONE 'America/Recife')
          - INTERVAL '3 hours'
        ) BETWEEN $2 AND $3
      GROUP BY
        p.id,
        p.cliente_nome,
        p.total,
        p.tipo_entrega,
        p.farofa,
        p.vinagrete,
        p.observacoes,
        p.data_pedido
      ORDER BY p.data_pedido DESC
    `;

    const { rows } = await pool.query(sql, [
      tenantId,
      inicio,
      fim
    ]);
    return res.json(rows);
  } catch (erro) {
    console.error('Erro ao listar pedidos:', erro);
    return res.status(500).json({ erro: 'Erro no banco' });
  }
});

// Zerar histórico de vendas da loja
app.delete('/api/relatorios/zerar/:tenantId', async (req, res) => {
  const { tenantId } = req.params;

  try {
    await pool.query(
      'DELETE FROM pedidos WHERE tenant_id = $1',
      [tenantId]
    );

    return res.json({ mensagem: 'Histórico zerado com sucesso!' });
  } catch (erro) {
    console.error('Erro ao zerar histórico:', erro);
    return res.status(500).json({ erro: 'Erro interno ao zerar vendas.' });
  }
});

