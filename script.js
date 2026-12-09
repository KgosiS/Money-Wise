const searchInput = document.querySelector("#help-search");
const articleRows = [...document.querySelectorAll(".article-row")];
const noResults = document.querySelector("#no-results");

function filterArticles(query) {
  const normalizedQuery = query.trim().toLowerCase();
  let visibleCount = 0;

  for (const article of articleRows) {
    const searchableText = `${article.dataset.search} ${article.textContent}`.toLowerCase();
    const isVisible = !normalizedQuery || searchableText.includes(normalizedQuery);
    article.hidden = !isVisible;
    if (isVisible) visibleCount += 1;
  }

  noResults.hidden = visibleCount > 0;
}

searchInput.addEventListener("input", () => filterArticles(searchInput.value));

document.querySelectorAll(".quick-searches button").forEach((button) => {
  button.addEventListener("click", () => {
    searchInput.value = button.dataset.query;
    filterArticles(searchInput.value);
    searchInput.focus();
    document.querySelector("#popular-articles").scrollIntoView({ behavior: "smooth" });
  });
});

document.querySelectorAll(".topic-card").forEach((card) => {
  card.addEventListener("click", () => {
    searchInput.value = card.dataset.topic;
    filterArticles(searchInput.value);
  });
});

document.querySelector(".search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  document.querySelector("#popular-articles").scrollIntoView({ behavior: "smooth" });
});

const menuToggle = document.querySelector(".menu-toggle");
const headerNav = document.querySelector(".header-nav");
menuToggle.addEventListener("click", () => {
  const isExpanded = menuToggle.getAttribute("aria-expanded") === "true";
  menuToggle.setAttribute("aria-expanded", String(!isExpanded));
  headerNav.classList.toggle("is-open", !isExpanded);
});

headerNav.querySelectorAll("a").forEach((link) => {
  link.addEventListener("click", () => {
    menuToggle.setAttribute("aria-expanded", "false");
    headerNav.classList.remove("is-open");
  });
});

document.querySelector("#year").textContent = new Date().getFullYear();
