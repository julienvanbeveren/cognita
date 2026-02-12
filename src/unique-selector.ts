/**
 * Browser-compatible unique-selector implementation
 * Based on unique-selector@0.5.0 library
 *
 * Returns a string of JavaScript code that can be injected into a browser context
 * to provide unique CSS selector generation functionality.
 */
export function getUniqueSelectorCode(): string {
  return `
        // Helper: Check if element is a DOM element
        function isElement(el) {
            if (typeof HTMLElement === 'object') {
                return el instanceof HTMLElement;
            }
            return !!el && typeof el === 'object' && el.nodeType === 1 && typeof el.nodeName === 'string';
        }

        // Get ID selector
        function getID(el) {
            const id = el.getAttribute('id');
            if (id !== null && id !== '') {
                // Use attribute selector for IDs with any special characters
                // that are invalid in #id CSS selectors (digits at start, spaces, parens, colons, brackets, etc.)
                return /(?:^\\\\d|[\\\\s:()\\\\[\\\\]#.>+~,'"=^$*|!@%&])/.test(id)
                    ? '[id="' + id.replace(/"/g, '\\\\\\\\"') + '"]'
                    : '#' + id;
            }
            return null;
        }

        // Get tag selector
        function getTag(el) {
            return el.tagName.toLowerCase().replace(/:/g, '\\\\\\\\:');
        }

        // Get nth-child selector
        function getNthChild(element) {
            let counter = 0;
            const parentNode = element.parentNode;
            if (parentNode) {
                const childNodes = parentNode.childNodes;
                const len = childNodes.length;
                for (let k = 0; k < len; k++) {
                    const sibling = childNodes[k];
                    if (isElement(sibling)) {
                        counter++;
                        if (sibling === element) {
                            return ':nth-child(' + counter + ')';
                        }
                    }
                }
            }
            return null;
        }

        // Get classes
        function getClasses(el) {
            if (!el.hasAttribute('class')) {
                return [];
            }
            try {
                const classList = Array.prototype.slice.call(el.classList);
                return classList.filter(function (item) {
                    return /^[a-z_-][a-z\\\\d_-]*$/i.test(item) ? item : null;
                });
            } catch (e) {
                const className = el.getAttribute('class');
                if (!className) return [];
                return className.trim().replace(/\\\\s+/g, ' ').split(' ');
            }
        }

        // Get class selectors
        function getClassSelectors(el) {
            const classList = getClasses(el).filter(Boolean);
            return classList.map(function (cl) {
                return '.' + cl;
            });
        }

        // Get attribute selectors
        function getAttributes(el, attributesToIgnore) {
            if (!attributesToIgnore) attributesToIgnore = ['id', 'class', 'length'];
            const attributes = el.attributes;
            const attrs = Array.from(attributes);
            return attrs.reduce(function (sum, next) {
                if (attributesToIgnore.indexOf(next.nodeName) === -1) {
                    sum.push('[' + next.nodeName + '="' + next.value + '"]');
                }
                return sum;
            }, []);
        }

        // Get combinations
        function kCombinations(result, items, data, start, end, index, k) {
            if (index === k) {
                result.push(data.slice(0, index).join(''));
                return;
            }
            for (let i = start; i <= end && end - i + 1 >= k - index; ++i) {
                data[index] = items[i];
                kCombinations(result, items, data, i + 1, end, index + 1, k);
            }
        }

        function getCombinations(items, k) {
            const result = [];
            const n = items.length;
            const data = [];
            for (let l = 1; l <= k; ++l) {
                kCombinations(result, items, data, 0, n - 1, 0, l);
            }
            return result;
        }

        // Get parents
        function getParents(el) {
            const parents = [];
            let currentElement = el;
            while (currentElement && isElement(currentElement)) {
                parents.push(currentElement);
                currentElement = currentElement.parentNode;
            }
            return parents;
        }

        // Check if selector is unique
        function isUnique(el, selector) {
            if (!selector) return false;
            const elems = el.ownerDocument.querySelectorAll(selector);
            return elems.length === 1 && elems[0] === el;
        }

        // Get all selectors
        function getAllSelectors(el, selectors, attributesToIgnore) {
            const funcs = {
                'Tag': getTag,
                'NthChild': getNthChild,
                'Attributes': function Attributes(elem) {
                    return getAttributes(elem, attributesToIgnore);
                },
                'Class': getClassSelectors,
                'ID': getID
            };
            return selectors.reduce(function (res, next) {
                res[next] = funcs[next](el);
                return res;
            }, {});
        }

        // Test uniqueness
        function testUniqueness(element, selector) {
            const parentNode = element.parentNode;
            if (!parentNode) return false;
            const elements = parentNode.querySelectorAll(selector);
            return elements.length === 1 && elements[0] === element;
        }

        // Get first unique selector
        function getFirstUnique(element, selectors) {
            return selectors.find(function (sel) {
                return testUniqueness(element, sel);
            });
        }

        // Get unique combination
        function getUniqueCombination(element, items, tag) {
            let combinations = getCombinations(items, 3);
            let firstUnique = getFirstUnique(element, combinations);
            if (firstUnique) {
                return firstUnique;
            }
            if (tag) {
                combinations = combinations.map(function (combination) {
                    return tag + combination;
                });
                firstUnique = getFirstUnique(element, combinations);
                if (firstUnique) {
                    return firstUnique;
                }
            }
            return null;
        }

        // Get unique selector for element
        function getUniqueSelector(element, selectorTypes, attributesToIgnore, excludeRegex) {
            const elementSelectors = getAllSelectors(element, selectorTypes, attributesToIgnore);
            if (excludeRegex && excludeRegex instanceof RegExp) {
                if (elementSelectors.ID && excludeRegex.test(elementSelectors.ID)) {
                    elementSelectors.ID = null;
                }
                elementSelectors.Class = elementSelectors.Class.filter(function (className) {
                    return !excludeRegex.test(className);
                });
            }
            for (let i = 0; i < selectorTypes.length; i++) {
                const selectorType = selectorTypes[i];
                const ID = elementSelectors.ID;
                const Tag = elementSelectors.Tag;
                const Classes = elementSelectors.Class;
                const Attributes = elementSelectors.Attributes;
                const NthChild = elementSelectors.NthChild;

                if (selectorType === 'ID') {
                    if (ID && testUniqueness(element, ID)) {
                        return ID;
                    }
                } else if (selectorType === 'Tag') {
                    if (Tag && testUniqueness(element, Tag)) {
                        return Tag;
                    }
                } else if (selectorType === 'Class') {
                    if (Classes && Classes.length) {
                        const foundSelector = getUniqueCombination(element, Classes, Tag);
                        if (foundSelector) {
                            return foundSelector;
                        }
                    }
                } else if (selectorType === 'Attributes') {
                    if (Attributes && Attributes.length) {
                        const foundSelector = getUniqueCombination(element, Attributes, Tag);
                        if (foundSelector) {
                            return foundSelector;
                        }
                    }
                } else if (selectorType === 'NthChild') {
                    if (NthChild) {
                        return NthChild;
                    }
                }
            }
            return '*';
        }

        // Main unique function
        function unique(el, options) {
            if (!options) options = {};
            const selectorTypes = options.selectorTypes || ['ID', 'Class', 'Tag', 'NthChild'];
            const attributesToIgnore = options.attributesToIgnore || ['id', 'class', 'length'];
            const excludeRegex = options.excludeRegex || null;
            const allSelectors = [];
            const parents = getParents(el);
            for (let i = 0; i < parents.length; i++) {
                const elem = parents[i];
                const selector = getUniqueSelector(elem, selectorTypes, attributesToIgnore, excludeRegex);
                if (selector) {
                    allSelectors.push(selector);
                }
            }
            const selectors = [];
            for (let i = 0; i < allSelectors.length; i++) {
                const it = allSelectors[i];
                selectors.unshift(it);
                const _selector = selectors.join(' > ');
                if (isUnique(el, _selector)) {
                    return _selector;
                }
            }
            return null;
        }

        // Expose globally
        window.unique = unique;
        window.uniqueSelector = unique;
    `;
}
