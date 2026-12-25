// Base URL configuration
const IMAGE_BASE_URL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? '../'  // Local development
    : '';  // GitHub Pages: pages.yml が infrastructure/workspaces/*/overview.drawio.svg を同階層にコピーするため同一オリジン参照
const REPO_BASE_URL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? '../'  // Local development
    : 'https://github.com/ishiharatma/aws-cdk-reference-architectures/tree/main/infrastructure/workspaces/';  // GitHub リポジトリ

// Convert relative path to absolute URL
function toAbsoluteImageUrl(relativePath) {
    if (!relativePath) return relativePath;
    if (relativePath.startsWith('http://') || relativePath.startsWith('https://')) {
        return relativePath;  // Already absolute
    }
    return IMAGE_BASE_URL + relativePath.replace(/^\.\.?\//, '');
}
function toAbsoluteLinkUrl(relativePath) {
    if (!relativePath) return relativePath;
    if (relativePath.startsWith('http://') || relativePath.startsWith('https://')) {
        return relativePath;  // Already absolute (pattern hosted in a separate repository)
    }
    return REPO_BASE_URL + relativePath.replace(/^\.\.?\//, '') + '#readme';
}

// A pattern whose link points at a full URL lives in a separate (external) repository
function isExternalUrl(value) {
    return typeof value === 'string' && /^https?:\/\//.test(value);
}
// Load patterns from JSON file
let allPatterns = [];
let filteredPatterns = [];
let categories = [];

// Difficulty labels in English
const difficultyLabels = {
    'beginner': 'Beginner',
    'intermediate': 'Intermediate',
    'advanced': 'Advanced'
};

// Load patterns on page load
async function loadPatterns() {
    try {
        const [patternsResponse, categoriesResponse] = await Promise.all([
            fetch('patterns.json'),
            fetch('categories.json')
        ]);
        allPatterns = await patternsResponse.json();
        categories = await categoriesResponse.json();
        
        // Sort patterns by date in descending order (newest first)
        allPatterns.sort((a, b) => new Date(b.date) - new Date(a.date));
        
        filteredPatterns = [...allPatterns];
        
        // Populate tag filter
        populateTagFilter();
        populateCategoryFilter();
        
        // Open the category given in the URL (?category=batch-file or ?category=all)
        applyCategoryFromUrl();
        
        // Render patterns
        filterPatterns();
        
        // Setup event listeners
        setupEventListeners();
    } catch (error) {
        console.error('Error loading patterns:', error);
        document.getElementById('patternsGrid').innerHTML = 
            '<div class="col-span-full text-center text-red-500">Failed to load patterns</div>';
    }
}

// Populate tag filter dropdown
function populateTagFilter() {
    const tags = new Set();
    allPatterns.forEach(pattern => {
        pattern.tags.forEach(tag => tags.add(tag));
    });
    
    const tagFilter = document.getElementById('tagFilter');
    tags.forEach(tag => {
        const option = document.createElement('option');
        option.value = tag;
        option.textContent = tag;
        tagFilter.appendChild(option);
    });
}

// Selecting this value groups every pattern under its category headings
const ALL_CATEGORIES = 'all';

// Populate category filter dropdown, with the number of patterns in each category
function populateCategoryFilter() {
    const categoryFilter = document.getElementById('categoryFilter');
    categories.forEach(category => {
        const count = allPatterns.filter(pattern => pattern.categories.includes(category.id)).length;
        const option = document.createElement('option');
        option.value = category.id;
        option.textContent = `${category.label.en} (${count})`;
        option.title = category.label.ja;
        categoryFilter.appendChild(option);
    });
}

// Set the category filter from the URL; an unknown category shows all patterns
function applyCategoryFromUrl() {
    const requested = new URLSearchParams(window.location.search).get('category');
    const known = requested === ALL_CATEGORIES || categories.some(category => category.id === requested);
    document.getElementById('categoryFilter').value = known ? requested : '';
}

// Keep the selected category in the URL so that the view can be shared
function onCategoryChange() {
    const url = new URL(window.location.href);
    const selected = document.getElementById('categoryFilter').value;
    if (selected) {
        url.searchParams.set('category', selected);
    } else {
        url.searchParams.delete('category');
    }
    window.history.pushState({}, '', url);
    filterPatterns();
}

// Category heading, spanning the whole grid
function createCategoryHeading(category, count) {
    return `
        <div class="col-span-full border-b border-gray-300 pb-2 mt-4">
            <h2 class="text-xl font-bold text-gray-900">${category.label.en} <span class="text-gray-500 text-base font-normal">(${count})</span></h2>
            <p class="text-gray-600 text-sm" lang="ja">${category.label.ja}</p>
        </div>
    `;
}

// Cards under category headings. A pattern in several categories appears under each of them.
function createCategorySections(selected) {
    return categories
        .filter(category => selected === ALL_CATEGORIES || category.id === selected)
        .map(category => {
            const patterns = filteredPatterns.filter(pattern => pattern.categories.includes(category.id));
            if (patterns.length === 0) return '';
            return createCategoryHeading(category, patterns.length) + patterns.map(createPatternCard).join('');
        })
        .join('');
}

// Render pattern cards
function renderPatterns() {
    const grid = document.getElementById('patternsGrid');
    const noResults = document.getElementById('noResults');
    const patternCount = document.getElementById('patternCount');
    
    if (filteredPatterns.length === 0) {
        grid.classList.add('hidden');
        noResults.classList.remove('hidden');
        patternCount.textContent = '0';
        return;
    }
    
    grid.classList.remove('hidden');
    noResults.classList.add('hidden');
    patternCount.textContent = filteredPatterns.length;
    
    const selectedCategory = document.getElementById('categoryFilter').value;
    grid.innerHTML = selectedCategory
        ? createCategorySections(selectedCategory)
        : filteredPatterns.map(pattern => createPatternCard(pattern)).join('');
}

// Create a pattern card HTML
function createPatternCard(pattern) {
    const tags = pattern.tags.map(tag =>
        `<span class="bg-blue-100 text-blue-800 text-xs px-2 py-1 rounded">${tag}</span>`
    ).join('');

    const difficultyClass = `difficulty-${pattern.difficulty}`;
    const difficultyLabel = difficultyLabels[pattern.difficulty] || pattern.difficulty;
    const levelBadgeHTML = pattern.level
        ? `<span class="level-badge level-${pattern.level}">Lv.${pattern.level}</span>`
        : '';

    // External repo badge: shown when the pattern is hosted outside this repository
    const isExternal = isExternalUrl(pattern.link);
    const externalBadgeHTML = isExternal
        ? `<span class="external-badge" title="Hosted in a separate GitHub repository">External repo</span>`
        : '';

    // NEW ribbon: within 7 days of date
    const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const isNew = (Date.now() - new Date(pattern.date).getTime()) <= ONE_WEEK_MS;
    const newRibbonHTML = isNew ? `<div class="ribbon ribbon-new">NEW</div>` : '';

    // DRAFT ribbon: draft flag
    const draftRibbonHTML = pattern.draft ? `<div class="ribbon ribbon-draft">DRAFT</div>` : '';

    // Convert paths to absolute URLs
    const imageUrl = toAbsoluteImageUrl(pattern.image);
    const linkUrl = toAbsoluteLinkUrl(pattern.link);
    
    // Image HTML
    const imageHTML = pattern.image 
        ? `<div class="pattern-image-container mb-4">
               <img src="${imageUrl}" alt="${pattern.title}" class="pattern-image" onclick="openModal('${imageUrl}', '${pattern.title.replace(/'/g, "\\'")}')">  
           </div>`
        : '';
    
    // Article links HTML
    const articleLinksHTML = createArticleLinksHTML(pattern.articles);

    // View Pattern button: disabled ("Coming Soon") while the pattern is a draft
    const viewButtonHTML = pattern.draft
        ? `<span class="inline-flex items-center justify-center w-full text-center bg-gray-200 text-gray-400 font-semibold py-2 px-4 rounded gap-2 cursor-not-allowed select-none" aria-disabled="true" title="This pattern is still a draft and not published yet">
                        Coming Soon
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" width="16" height="16">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                    </span>`
        : `<a href="${linkUrl}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center justify-center w-full text-center bg-aws-orange hover:bg-orange-600 text-white font-semibold py-2 px-4 rounded transition gap-2">
                        View Pattern
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" width="16" height="16">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                        </svg>
                    </a>`;

    return `
        <div class="pattern-card bg-white rounded-lg shadow-md overflow-hidden border border-gray-200">
            ${newRibbonHTML}
            ${draftRibbonHTML}
            <div class="pattern-card-content">
                <!-- Pattern Image -->
                ${imageHTML}
                
                <!-- Difficulty / Level Badges -->
                <div class="mb-3 flex items-center justify-between">
                    <div class="flex items-center gap-2 flex-wrap">
                        <span class="difficulty-badge ${difficultyClass}">${difficultyLabel}</span>
                        ${levelBadgeHTML}
                        ${externalBadgeHTML}
                    </div>
                    <span class="text-xs text-gray-400">${pattern.date}</span>
                </div>
                
                <div class="pattern-card-body">
                    <!-- Title and Description -->
                    <h3 class="text-lg font-bold text-gray-900 mb-2">${pattern.title}</h3>
                    <p class="text-gray-600 text-sm mb-4 flex-1">${pattern.description}</p>
                    
                    <!-- Article Links -->
                    ${articleLinksHTML}
                    
                    <!-- Tags -->
                    <div class="flex flex-wrap gap-2 mb-4">
                        ${tags}
                    </div>
                    
                    <!-- View Pattern Button -->
                    ${viewButtonHTML}
                </div>
            </div>
        </div>
    `;
}

// Create article links HTML
function createArticleLinksHTML(articles) {
    if (!articles) return '';
    
    const links = [];
    
    if (articles.devto) {
        links.push(`<a href="${articles.devto}" target="_blank" rel="noopener noreferrer" class="article-link devto" title="Read on DEV.to">DEV</a>`);
    }
    
    if (articles.zenn) {
        links.push(`<a href="${articles.zenn}" target="_blank" rel="noopener noreferrer" class="article-link zenn" title="Read on Zenn">Z</a>`);
    }
    
    if (articles.qiita) {
        links.push(`<a href="${articles.qiita}" target="_blank" rel="noopener noreferrer" class="article-link qiita" title="Read on Qiita">Q</a>`);
    }
    
    if (links.length === 0) return '';
    
    return `<div class="article-links">${links.join('')}</div>`;
}

// Filter patterns based on search and filters
function filterPatterns() {
    const searchTerm = document.getElementById('searchInput').value.toLowerCase();
    const difficultyFilter = document.getElementById('difficultyFilter').value;
    const tagFilter = document.getElementById('tagFilter').value;
    const categoryFilter = document.getElementById('categoryFilter').value;
    
    filteredPatterns = allPatterns.filter(pattern => {
        // Search filter
        const matchesSearch = !searchTerm || 
            pattern.title.toLowerCase().includes(searchTerm) ||
            pattern.description.toLowerCase().includes(searchTerm) ||
            pattern.tags.some(tag => tag.toLowerCase().includes(searchTerm));
        
        // Difficulty filter
        const matchesDifficulty = !difficultyFilter || pattern.difficulty === difficultyFilter;
        
        // Tag filter
        const matchesTag = !tagFilter || pattern.tags.includes(tagFilter);
        
        // Category filter
        const matchesCategory = !categoryFilter || categoryFilter === ALL_CATEGORIES ||
            pattern.categories.includes(categoryFilter);
        
        return matchesSearch && matchesDifficulty && matchesTag && matchesCategory;
    });
    
    renderPatterns();
}

// Setup event listeners
function setupEventListeners() {
    document.getElementById('searchInput').addEventListener('input', filterPatterns);
    document.getElementById('difficultyFilter').addEventListener('change', filterPatterns);
    document.getElementById('tagFilter').addEventListener('change', filterPatterns);
    document.getElementById('categoryFilter').addEventListener('change', onCategoryChange);
    window.addEventListener('popstate', () => {
        applyCategoryFromUrl();
        filterPatterns();
    });
    
    // Modal event listeners
    const modal = document.getElementById('imageModal');
    const modalClose = document.querySelector('.modal-close');
    
    modalClose.onclick = function() {
        modal.style.display = 'none';
    };
    
    window.onclick = function(event) {
        if (event.target === modal) {
            modal.style.display = 'none';
        }
    };
    
    // QR code modal event listeners
    const qrModal = document.getElementById('qrCodeModal');
    const qrButton = document.getElementById('qrCodeButton');
    const qrModalClose = document.getElementById('qrCodeModalClose');

    // ESC key to close modal
    document.addEventListener('keydown', function(event) {
        if (event.key === 'Escape' && modal.style.display === 'block') {
            modal.style.display = 'none';
        }
        if (event.key === 'Escape' && qrModal.classList.contains('show')) {
            qrModal.classList.remove('show');
        }
    });

    qrButton.addEventListener('click', function() {
        qrModal.classList.add('show');
    });

    // モバイルボトムナビのQRコードボタン
    const qrButtonMobile = document.getElementById('qrCodeButtonMobile');
    if (qrButtonMobile) {
        qrButtonMobile.addEventListener('click', function() {
            qrModal.classList.add('show');
        });
    }

    qrModalClose.addEventListener('click', function() {
        qrModal.classList.remove('show');
    });

    qrModal.addEventListener('click', function(event) {
        if (event.target === qrModal) {
            qrModal.classList.remove('show');
        }
    });

    // Scroll to top button
    const scrollToTopBtn = document.getElementById('scrollToTop');
    
    window.addEventListener('scroll', function() {
        if (window.pageYOffset > 300) {
            scrollToTopBtn.classList.add('show');
        } else {
            scrollToTopBtn.classList.remove('show');
        }
    });
    
    scrollToTopBtn.addEventListener('click', function() {
        window.scrollTo({
            top: 0,
            behavior: 'smooth'
        });
    });
}

// Open image modal
function openModal(imageSrc, title) {
    const modal = document.getElementById('imageModal');
    const modalImg = document.getElementById('modalImage');
    const captionText = document.getElementById('modalCaption');
    
    modal.style.display = 'block';
    modalImg.src = imageSrc;
    captionText.textContent = title;
}

// Initialize on page load
document.addEventListener('DOMContentLoaded', loadPatterns);
