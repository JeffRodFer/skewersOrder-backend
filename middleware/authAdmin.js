// middleware/authAdmin.js
const jwt = require('jsonwebtoken');

function exigirAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const [scheme, token] = authHeader.trim().split(/\s+/);

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ erro: 'Token de autenticação ausente.' });
  }

  if (!process.env.JWT_SECRET) {
    console.error('JWT_SECRET não configurado no ambiente.');
    return res.status(500).json({ erro: 'Erro de configuração de autenticação.' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.admin = payload;
    return next();
  } catch (err) {
    return res.status(401).json({ erro: 'Token inválido ou expirado.' });
  }
}

module.exports = exigirAdmin;