const ffmpegPath = require('ffmpeg-static');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const framesDir = path.join(__dirname, '..', 'public', 'frames');
if (!fs.existsSync(framesDir)) {
  fs.mkdirSync(framesDir, { recursive: true });
}

// Limpa frames antigos se existirem
const existingFiles = fs.readdirSync(framesDir);
for (const file of existingFiles) {
  if (file.endsWith('.webp')) {
    fs.unlinkSync(path.join(framesDir, file));
  }
}

const inputVideo = path.join(__dirname, '..', 'hero.mp4');
const outputPattern = path.join(framesDir, 'frame-%03d.webp');

console.log('Utilizando binário ffmpeg em:', ffmpegPath);
console.log('Entrada:', inputVideo);
console.log('Saída:', outputPattern);

// Comando: fps=24, scale=1080:-1, quality=82
const cmd = `"${ffmpegPath}" -y -i "${inputVideo}" -vf "fps=24,scale=1080:-1" -quality 82 "${outputPattern}"`;
console.log('Executando:', cmd);

try {
  execSync(cmd, { stdio: 'inherit' });
  const generatedFiles = fs.readdirSync(framesDir).filter(f => f.endsWith('.webp'));
  console.log(`\nConversão concluída com sucesso! Total de frames gerados: ${generatedFiles.length}`);
} catch (error) {
  console.error('Erro durante a conversão:', error);
  process.exit(1);
}
