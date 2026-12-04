/*
 * Application API Configuration
 * 
 * - If running locally (localhost / 127.0.0.1), uses same-origin ("").
 * - If hosted on a separate frontend platform (Vercel, GitHub Pages, Netlify), automatically
 *   routes API requests to the deployed Render backend.
 */
(function() {
  var host = window.location.hostname;
  var isLocalHost = (host === "localhost" || host === "127.0.0.1");

  window.APP_CONFIG = {
    apiBase: isLocalHost ? "" : "https://road-accident-severity-advisory.onrender.com"
  };
})();
