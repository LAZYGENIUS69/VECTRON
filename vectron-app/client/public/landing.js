(() => {
  const canvas = document.getElementById('particle-canvas');
  const context = canvas.getContext('2d');
  const particleCount = 60;
  const particles = [];
  const colors = ['#00D9FF', '#00D9FF'];
  let width = 0;
  let height = 0;
  let animationFrame = 0;

  function resizeCanvas() {
    width = canvas.offsetWidth;
    height = canvas.offsetHeight;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function createParticle() {
    const driftScale = Math.random() * 0.18 + 0.06;
    return {
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * driftScale,
      vy: (Math.random() - 0.5) * driftScale,
      size: Math.random() * 2.5 + 1.5,
      color: colors[Math.floor(Math.random() * colors.length)]
    };
  }

  function populateParticles() {
    particles.length = 0;
    for (let i = 0; i < particleCount; i += 1) {
      particles.push(createParticle());
    }
  }

  function drawConnections() {
    for (let i = 0; i < particles.length; i += 1) {
      for (let j = i + 1; j < particles.length; j += 1) {
        const a = particles[i];
        const b = particles[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const distance = Math.sqrt(dx * dx + dy * dy);
        if (distance < 160 && (i + j) % 3 === 0) {
          const opacity = 1 - distance / 160;
          context.strokeStyle = `rgba(0, 217, 255, ${0.15 * opacity})`;
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
          context.stroke();
        }
      }
    }
  }

  function updateParticles() {
    particles.forEach((particle) => {
      particle.x += particle.vx;
      particle.y += particle.vy;

      if (particle.x < -40) particle.x = width + 40;
      if (particle.x > width + 40) particle.x = -40;
      if (particle.y < -40) particle.y = height + 40;
      if (particle.y > height + 40) particle.y = -40;
    });
  }

  function drawParticles() {
    particles.forEach((particle) => {
      context.fillStyle = particle.color;
      context.shadowBlur = particle.color === '#00D9FF' ? 24 : 18;
      context.shadowColor = particle.color;
      context.beginPath();
      context.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
      context.fill();
    });
    context.shadowBlur = 0;
  }

  function render() {
    context.clearRect(0, 0, width, height);
    updateParticles();
    drawConnections();
    drawParticles();
    animationFrame = window.requestAnimationFrame(render);
  }

  function onResize() {
    resizeCanvas();
    populateParticles();
  }

  onResize();
  render();
  window.addEventListener('resize', onResize);

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    });
  }, {
    threshold: 0.18,
    rootMargin: '0px 0px -8% 0px'
  });

  document.querySelectorAll('.reveal-on-scroll').forEach((element) => {
    observer.observe(element);
  });

  window.addEventListener('beforeunload', () => {
    window.cancelAnimationFrame(animationFrame);
  });
})();
