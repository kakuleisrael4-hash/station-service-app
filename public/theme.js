// Applique le thème persisté AVANT le premier paint (évite le flash).
try {
  if (localStorage.getItem('kkcoil.theme') === 'light') document.documentElement.setAttribute('data-theme', 'light');
} catch (e) { /* stockage indisponible */ }
