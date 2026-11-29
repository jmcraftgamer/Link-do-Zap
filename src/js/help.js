(function () {
  'use strict';

  function initHelpCenter() {
    const data = window.AppHelp;
    const overlay = document.getElementById('helpOverlay');
    const navButton = document.getElementById('helpNavBtn');
    if (!data || !overlay || !navButton) return;

    const main = document.getElementById('helpMain');
    const searchInput = document.getElementById('helpSearch');
    const searchClear = document.getElementById('helpSearchClear');
    const closeButton = document.getElementById('helpClose');
    const categoryList = document.getElementById('helpCategories');
    let lastFocused = null;

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    }

    function button(label, className, dataset) {
      const node = element('button', className, label);
      node.type = 'button';
      for (const [key, value] of Object.entries(dataset || {})) node.dataset[key] = value;
      return node;
    }

    function icon(name) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '18');
      svg.setAttribute('height', '18');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const paths = {
        search: ['M21 21l-4.35-4.35', 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z'],
        arrow: ['M5 12h14', 'm13 6 6 6-6 6'],
        back: ['M19 12H5', 'm11 18-6-6 6-6'],
        clock: ['M12 8v4l3 2', 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z'],
        book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
        grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
        alert: ['M12 9v4', 'M12 17h.01', 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z']
      };
      for (const d of paths[name] || paths.book) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
      }
      return svg;
    }

    function renderCategoryNavigation(activeId) {
      categoryList.replaceChildren();
      const all = button('Todos os artigos', 'help-nav-item', { helpCategory: 'all' });
      all.prepend(icon('grid'));
      if (!activeId) all.setAttribute('aria-current', 'page');
      categoryList.appendChild(all);
      for (const category of data.categories) {
        const count = data.listByCategory(category.id).length;
        const item = button('', 'help-nav-item', { helpCategory: category.id });
        item.append(icon('book'), element('span', 'help-nav-label', category.title), element('span', 'help-nav-count', String(count)));
        if (activeId === category.id) item.setAttribute('aria-current', 'page');
        categoryList.appendChild(item);
      }
    }

    function articleCard(article) {
      const category = data.getCategory(article.category);
      const card = button('', 'help-article-card', { helpArticle: article.id });
      const top = element('div', 'help-card-top');
      top.append(element('span', `help-category-badge help-category-${article.category}`, category ? category.title : 'Artigo'));
      const arrow = element('span', 'help-card-arrow');
      arrow.appendChild(icon('arrow'));
      top.appendChild(arrow);
      card.append(top, element('h3', 'help-card-title', article.title), element('p', 'help-card-summary', article.summary));
      const meta = element('div', 'help-card-meta');
      meta.appendChild(icon('clock'));
      meta.append(element('span', '', `${data.readingTime(article)} min de leitura`));
      card.appendChild(meta);
      return card;
    }

    function pageHeader(kicker, title, description) {
      const header = element('header', 'help-page-header');
      header.append(element('span', 'help-kicker', kicker), element('h1', 'help-page-title', title));
      if (description) header.appendChild(element('p', 'help-page-description', description));
      return header;
    }

    function renderHome() {
      renderCategoryNavigation('');
      const fragment = document.createDocumentFragment();
      const hero = element('section', 'help-hero');
      const heroCopy = element('div', 'help-hero-copy');
      heroCopy.append(element('span', 'help-kicker', 'Base de conhecimento do app'), element('h1', '', 'Tudo o que você precisa para operar o Assistente do Zap.'), element('p', '', 'Encontre instruções por tela, função ou sintoma. Os artigos explicam o passo a passo, as regras e os cuidados de cada parte do sistema.'));
      const heroStats = element('div', 'help-hero-stats');
      heroStats.append(element('strong', '', String(data.articles.length)), element('span', '', 'artigos'), element('strong', '', String(data.categories.length)), element('span', '', 'categorias'));
      heroCopy.appendChild(heroStats);
      hero.appendChild(heroCopy);
      const heroIcon = element('div', 'help-hero-icon');
      heroIcon.appendChild(icon('book'));
      hero.appendChild(heroIcon);
      fragment.appendChild(hero);

      const featured = data.articles.filter(article => article.featured).slice(0, 6);
      const featuredSection = element('section', 'help-section-block');
      featuredSection.append(element('div', 'help-section-heading'), element('h2', '', 'Comece pelos essenciais'));
      const featuredGrid = element('div', 'help-card-grid');
      for (const article of featured) featuredGrid.appendChild(articleCard(article));
      featuredSection.appendChild(featuredGrid);
      fragment.appendChild(featuredSection);

      const categoriesSection = element('section', 'help-section-block');
      const categoryHeading = element('div', 'help-section-heading');
      categoryHeading.append(element('h2', '', 'Navegue por categoria'));
      categoriesSection.appendChild(categoryHeading);
      const categoryGrid = element('div', 'help-category-grid');
      for (const category of data.categories) {
        const card = button('', 'help-category-card', { helpCategory: category.id });
        const count = data.listByCategory(category.id).length;
        card.append(element('span', `help-category-icon help-category-${category.id}`, ''), element('h3', '', category.title), element('p', '', category.description), element('span', 'help-category-total', `${count} artigo${count === 1 ? '' : 's'}`));
        card.querySelector('.help-category-icon').appendChild(icon(category.id === 'troubleshooting' ? 'alert' : 'book'));
        categoryGrid.appendChild(card);
      }
      categoriesSection.appendChild(categoryGrid);
      fragment.appendChild(categoriesSection);

      const troubleshoot = button('', 'help-troubleshoot-banner', { helpArticle: 'problemas-app' });
      troubleshoot.append(icon('alert'), element('span', '', 'Algo não está funcionando?'), element('strong', '', 'Abra a solução de problemas'));
      fragment.appendChild(troubleshoot);
      main.replaceChildren(fragment);
      main.scrollTop = 0;
    }

    function renderCategory(categoryId) {
      if (categoryId === 'all') {
        renderCategoryNavigation('');
        const fragment = document.createDocumentFragment();
        fragment.appendChild(pageHeader('Todos os artigos', 'Base completa de conhecimento', `${data.articles.length} artigos organizados por assunto.`));
        const grid = element('div', 'help-card-grid help-all-grid');
        for (const article of data.articles) grid.appendChild(articleCard(article));
        fragment.appendChild(grid);
        main.replaceChildren(fragment);
        main.scrollTop = 0;
        return;
      }
      const category = data.getCategory(categoryId);
      if (!category) return renderHome();
      renderCategoryNavigation(category.id);
      const articles = data.listByCategory(category.id);
      const fragment = document.createDocumentFragment();
      const back = button('Voltar à visão geral', 'help-back-button', { helpHome: '1' });
      back.prepend(icon('back'));
      fragment.append(back, pageHeader(category.title, category.title, category.description));
      const grid = element('div', 'help-card-grid help-all-grid');
      for (const article of articles) grid.appendChild(articleCard(article));
      fragment.appendChild(grid);
      main.replaceChildren(fragment);
      main.scrollTop = 0;
    }

    function renderBlock(block) {
      if (block.type === 'paragraph') return element('p', 'help-paragraph', block.text);
      if (block.type === 'list') {
        const list = element('ul', 'help-list');
        for (const item of block.items || []) list.appendChild(element('li', '', item));
        return list;
      }
      if (block.type === 'steps') {
        const list = element('ol', 'help-steps');
        (block.items || []).forEach((item, index) => {
          const li = element('li', 'help-step');
          li.append(element('span', 'help-step-number', String(index + 1)), element('div', 'help-step-text', item));
          list.appendChild(li);
        });
        return list;
      }
      if (block.type === 'callout') {
        const callout = element('aside', `help-callout help-callout-${block.tone || 'info'}`);
        callout.append(element('strong', 'help-callout-title', block.title || 'Importante'), element('p', '', block.text));
        return callout;
      }
      if (block.type === 'table') {
        const wrapper = element('div', 'help-table-wrap');
        const table = element('table', 'help-table');
        const thead = element('thead');
        const headRow = element('tr');
        for (const header of block.headers || []) headRow.appendChild(element('th', '', header));
        thead.appendChild(headRow);
        const tbody = element('tbody');
        for (const row of block.rows || []) {
          const tr = element('tr');
          for (const cell of row) tr.appendChild(element('td', '', cell));
          tbody.appendChild(tr);
        }
        table.append(thead, tbody);
        wrapper.appendChild(table);
        return wrapper;
      }
      return null;
    }

    function renderArticle(articleId) {
      const article = data.getArticle(articleId);
      if (!article) return renderHome();
      const category = data.getCategory(article.category);
      renderCategoryNavigation(article.category);
      const fragment = document.createDocumentFragment();
      const back = button(`Voltar para ${category ? category.title : 'Ajuda'}`, 'help-back-button', { helpCategory: article.category });
      back.prepend(icon('back'));
      fragment.appendChild(back);

      const header = element('header', 'help-article-header');
      header.append(element('span', `help-category-badge help-category-${article.category}`, category ? category.title : 'Artigo'), element('h1', 'help-article-title', article.title), element('p', 'help-article-summary', article.summary));
      const meta = element('div', 'help-article-meta');
      meta.appendChild(icon('clock'));
      meta.append(element('span', '', `${data.readingTime(article)} min de leitura`), element('span', 'help-meta-dot', '•'), element('span', '', 'Guia interno do app'));
      header.appendChild(meta);
      fragment.appendChild(header);

      const layout = element('div', 'help-article-layout');
      const toc = element('nav', 'help-toc');
      toc.setAttribute('aria-label', 'Neste artigo');
      toc.appendChild(element('strong', '', 'Neste artigo'));
      const tocList = element('div', 'help-toc-list');
      (article.sections || []).forEach((item, index) => {
        const link = element('a', '', item.title);
        link.href = `#help-section-${index + 1}`;
        tocList.appendChild(link);
      });
      toc.appendChild(tocList);
      const body = element('article', 'help-article-body');
      (article.sections || []).forEach((item, index) => {
        const section = element('section', 'help-article-section');
        section.id = `help-section-${index + 1}`;
        section.appendChild(element('h2', '', item.title));
        for (const block of item.blocks || []) {
          const node = renderBlock(block);
          if (node) section.appendChild(node);
        }
        body.appendChild(section);
      });
      layout.append(toc, body);
      fragment.appendChild(layout);

      const related = (article.related || []).map(data.getArticle).filter(Boolean);
      if (related.length) {
        const relatedSection = element('section', 'help-related');
        relatedSection.appendChild(element('h2', '', 'Continue lendo'));
        const grid = element('div', 'help-card-grid');
        for (const item of related.slice(0, 3)) grid.appendChild(articleCard(item));
        relatedSection.appendChild(grid);
        fragment.appendChild(relatedSection);
      }
      main.replaceChildren(fragment);
      main.scrollTop = 0;
    }

    function renderSearch(query) {
      const term = String(query || '').trim();
      const results = data.search(term);
      renderCategoryNavigation('');
      const fragment = document.createDocumentFragment();
      fragment.appendChild(pageHeader('Busca', `Resultados para “${term}”`, `${results.length} artigo${results.length === 1 ? '' : 's'} encontrado${results.length === 1 ? '' : 's'}.`));
      if (!results.length) {
        const empty = element('div', 'help-search-empty');
        empty.appendChild(icon('search'));
        empty.append(element('h2', '', 'Nenhum artigo encontrado'), element('p', '', 'Tente palavras como conexão, provedor, modelo, treinamento, áudio, fatura, assinatura, log ou campanha.'), button('Ver todos os artigos', 'help-primary-button', { helpCategory: 'all' }));
        fragment.appendChild(empty);
      } else {
        const grid = element('div', 'help-card-grid help-all-grid');
        for (const article of results) grid.appendChild(articleCard(article));
        fragment.appendChild(grid);
      }
      main.replaceChildren(fragment);
      main.scrollTop = 0;
    }

    function open(articleId) {
      lastFocused = document.activeElement;
      overlay.classList.add('active');
      overlay.setAttribute('aria-hidden', 'false');
      document.body.classList.add('help-open');
      searchInput.value = '';
      searchClear.hidden = true;
      if (articleId) renderArticle(articleId);
      else renderHome();
      window.setTimeout(() => searchInput.focus(), 0);
    }

    function close() {
      overlay.classList.remove('active');
      overlay.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('help-open');
      if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
      else navButton.focus();
    }

    navButton.addEventListener('click', () => open());
    closeButton.addEventListener('click', close);
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    searchInput.addEventListener('input', () => {
      searchClear.hidden = !searchInput.value;
      if (searchInput.value.trim()) renderSearch(searchInput.value);
      else renderHome();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      searchClear.hidden = true;
      renderHome();
      searchInput.focus();
    });
    categoryList.addEventListener('click', (event) => {
      const target = event.target.closest('[data-help-category]');
      if (target) renderCategory(target.dataset.helpCategory);
    });
    main.addEventListener('click', (event) => {
      const article = event.target.closest('[data-help-article]');
      if (article) return renderArticle(article.dataset.helpArticle);
      const category = event.target.closest('[data-help-category]');
      if (category) return renderCategory(category.dataset.helpCategory);
      const home = event.target.closest('[data-help-home]');
      if (home) renderHome();
    });
    document.addEventListener('keydown', (event) => {
      if (!overlay.classList.contains('active')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        event.preventDefault();
        searchInput.focus();
      } else if (event.key === 'Tab') {
        const focusable = Array.from(overlay.querySelectorAll('button, input, a[href]')).filter(node => !node.disabled && !node.hidden);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });
    document.addEventListener('focusin', (event) => {
      if (overlay.classList.contains('active') && !overlay.contains(event.target)) searchInput.focus();
    });

    window.HelpCenter = { open, close, search: renderSearch };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initHelpCenter);
  else initHelpCenter();
})();
