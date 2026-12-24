const fs = require('fs');
const path = require('path');

module.exports = (req, res) => {

  if (req.url === '/' || req.url === '/index.html' || req.url === '') {
    const filePath = path.join(__dirname, '..', 'index.html');
    try {
      const data = fs.readFileSync(filePath, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(data);
    } catch (err) {
      console.error('Error reading index.html:', err);
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h1>404 - File Not Found</h1>');
    }
  } else {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<h1>404 - Page Not Found</h1>');
  }
};
