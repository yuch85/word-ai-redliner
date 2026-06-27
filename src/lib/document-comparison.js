/**
 * Document Comparison Module
 * Handles file upload, version extraction, and diff creation
 */

import { computeDiff } from 'office-word-diff';

let JSZip;

/**
 * Dynamically load JSZip when needed
 */
async function loadJSZip() {
    if (!JSZip) {
        JSZip = (await import('jszip')).default;
    }
    return JSZip;
}

function decodeXmlEntities(text) {
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

/**
 * Extracts readable paragraph text from WordprocessingML document.xml.
 * @param {string} docXml - The word/document.xml payload from a DOCX package
 * @returns {string} Plain text with paragraph breaks preserved
 */
export function extractTextFromDocumentXml(docXml) {
    if (!docXml) return '';

    const paragraphMatches = docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [docXml];
    const paragraphs = paragraphMatches.map((paragraphXml) => {
        let paragraphText = '';
        const tokenPattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g;
        let match;

        while ((match = tokenPattern.exec(paragraphXml)) !== null) {
            if (match[1] !== undefined) {
                paragraphText += decodeXmlEntities(match[1]);
            } else if (match[0].startsWith('<w:tab')) {
                paragraphText += '\t';
            } else {
                paragraphText += '\n';
            }
        }

        return paragraphText;
    });

    return paragraphs.filter(Boolean).join('\n');
}

/**
 * Extracts text from a Word document file (.docx)
 * @param {File} file - The Word document file
 * @returns {Promise<string>} - Plain text content
 */
export async function extractTextFromDocxFile(file) {
    try {
        const ZipLib = await loadJSZip();
        const arrayBuffer = await file.arrayBuffer();
        const zip = new ZipLib();
        const docZip = await zip.loadAsync(arrayBuffer);

        const documentXml = docZip.file('word/document.xml');
        if (!documentXml) {
            throw new Error('word/document.xml not found');
        }

        const docXml = await documentXml.async('string');
        return extractTextFromDocumentXml(docXml);
    } catch (error) {
        throw new Error(`Failed to extract text from document: ${error.message}`);
    }
}

/**
 * Builds semantic comparison runs from two text versions.
 * @param {string} baseText - Earlier/base version text
 * @param {string} newText - Later/comparison version text
 * @returns {Array<{type: string, text: string}>}
 */
export function buildComparisonRuns(baseText, newText) {
    return computeDiff(baseText, newText)
        .filter(([, text]) => text)
        .map(([op, text]) => ({
            type: op === -1 ? 'deleted' : (op === 1 ? 'inserted' : 'equal'),
            text
        }));
}

/**
 * Creates a new Word document with tracked changes showing the diff
 * @param {string} baseText - Earlier/base version text
 * @param {string} newText - Later/comparison version text
 * @param {Function} log - Logging function
 * @returns {Promise<void>}
 */
export async function createComparisonDocument(baseText, newText, log) {
    try {
        log('Computing differences...', 'info');

        const runs = buildComparisonRuns(baseText, newText);

        log('Creating comparison document...', 'info');

        // Create new Word document with tracked changes
        await Word.run(async (context) => {
            const body = context.document.body;

            // Add title
            const titlePara = body.insertParagraph('Document Comparison', Word.InsertLocation.start);
            titlePara.font.size = 24;
            titlePara.font.bold = true;

            // Add legend
            const legendPara = body.insertParagraph(
                'Legend: Red strikethrough = Deleted text | Green underline = Inserted text',
                Word.InsertLocation.after
            );
            legendPara.font.italic = true;
            legendPara.font.color = '#666';
            legendPara.font.size = 10;

            body.insertParagraph('', Word.InsertLocation.after); // Spacer

            // Enable track changes
            if (Word.ChangeTrackingMode) {
                context.document.changeTrackingMode = Word.ChangeTrackingMode.trackAll;
            }

            // Build comparison content
            let currentParagraph = body.insertParagraph('', Word.InsertLocation.after);
            let textBuffer = '';

            for (const { type, text } of runs) {
                if (type === 'equal') {
                    textBuffer += text;
                } else if (type === 'deleted') {
                    if (textBuffer) {
                        currentParagraph.insertText(textBuffer, Word.InsertLocation.end);
                        textBuffer = '';
                    }
                    const deletedRun = currentParagraph.insertText(text, Word.InsertLocation.end);
                    deletedRun.font.color = '#c00';
                    deletedRun.strikethrough = true;
                } else if (type === 'inserted') {
                    if (textBuffer) {
                        currentParagraph.insertText(textBuffer, Word.InsertLocation.end);
                        textBuffer = '';
                    }
                    const insertedRun = currentParagraph.insertText(text, Word.InsertLocation.end);
                    insertedRun.font.color = '#0c0';
                    insertedRun.underline = true;
                }

                if (textBuffer.length > 1000) {
                    currentParagraph.insertText(textBuffer, Word.InsertLocation.end);
                    textBuffer = '';
                    currentParagraph = body.insertParagraph('', Word.InsertLocation.after);
                }
            }

            if (textBuffer) {
                currentParagraph.insertText(textBuffer, Word.InsertLocation.end);
            }

            if (Word.ChangeTrackingMode) {
                context.document.changeTrackingMode = Word.ChangeTrackingMode.off;
            }

            await context.sync();
        });

        log('Comparison document created successfully', 'success');

    } catch (error) {
        log(`Failed to create comparison document: ${error.message}`, 'error');
        throw error;
    }
}
