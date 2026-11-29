/**
 * CLIP + MiMo cooperation.
 *
 * CLIP is the eyes: it reports what is actually in the photo (labels,
 * subjects, quality, confidence). MiMo is the brain: it receives those
 * grounded signals and writes the description / attraction mapping. A MiMo
 * failure must never lose a successful CLIP analysis, and the metadata-only
 * fallback is only for a CLIP outage.
 */

jest.mock('../../src/core/services/clipClient', () => ({
  classifyImage: jest.fn(),
  scoreQuality: jest.fn(),
  embedImage: jest.fn(),
  embedText: jest.fn(),
}));

jest.mock('../../src/core/services/mimoClient', () => ({
  callMimo: jest.fn(),
  parseJson: (text) =>
    JSON.parse(String(text).replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim()),
}));

jest.mock('../../src/core/services/prismaClient', () => ({
  tour: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  tourImageAnalysis: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn() },
  attraction: { findMany: jest.fn(), findUnique: jest.fn(), upsert: jest.fn() },
}));

const clip = require('../../src/core/services/clipClient');
const { callMimo } = require('../../src/core/services/mimoClient');
const { analyzeImage } = require('../../src/core/services/aiContentAnalyzer');

const tourContext = {
  title: 'Kayaking the Volta',
  description: 'A guided kayak trip on the Volta River.',
  category: 'Sports & Adventure',
  tags: ['kayak', 'river'],
  attractions: ['Cape Coast Castle', 'Kakum National Park'],
};

const clipClassification = {
  label: 'water_activities',
  confidence: 0.82,
  allScores: { water_activities: 0.82, sports_adventure: 0.12 },
  subjects: ['kayak', 'river'],
};

describe('analyzeImage (CLIP + MiMo)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.MIMO_IMAGE_ENRICH = '1';
    delete process.env.MIMO_IMAGE_MODEL;
    delete process.env.MIMO_IMAGE_ENRICH_MAX_TOKENS;
    clip.classifyImage.mockResolvedValue(clipClassification);
    clip.scoreQuality.mockResolvedValue({ score: 0.9, issues: [] });
  });

  afterEach(() => {
    delete process.env.MIMO_IMAGE_ENRICH;
    delete process.env.MIMO_IMAGE_MODEL;
    delete process.env.MIMO_IMAGE_ENRICH_MAX_TOKENS;
  });

  it('feeds grounded CLIP signals into MiMo and merges its enrichment', async () => {
    callMimo.mockResolvedValue(
      JSON.stringify({
        description: 'A kayak gliding across a calm river.',
        attractionRelevance: { 'Cape Coast Castle': 0.2, 'Kakum National Park': 0.9 },
        primaryAttraction: 'Kakum National Park',
      }),
    );

    const result = await analyzeImage('https://img.example/1.jpg', tourContext);

    expect(callMimo).toHaveBeenCalledTimes(1);
    const arg = callMimo.mock.calls[0][0];
    expect(arg.user).toContain('A guided kayak trip on the Volta River.');
    expect(arg.user).toContain('"kayak","river"');
    expect(arg.user).toContain('0.82');
    expect(arg.user).toContain('Cape Coast Castle');
    expect(arg.reasoningEffort).toBe('low');
    expect(arg.maxTokens).toBe(800);

    // CLIP's grounded signals survive untouched.
    expect(result.labels).toEqual(['water_activities', 'kayak', 'river']);
    expect(result.subjects).toEqual(['kayak', 'river']);
    expect(result.qualityScore).toBe(0.9);
    expect(result.categoryHint).toBe('water_activities');
    expect(result.isRelevantToTour).toBe(true);

    // MiMo adds the fields CLIP cannot produce.
    expect(result.description).toBe('A kayak gliding across a calm river.');
    expect(result.attractionRelevance).toEqual({
      'Cape Coast Castle': 0.2,
      'Kakum National Park': 0.9,
    });
    expect(result.primaryAttraction).toBe('Kakum National Park');
    expect(result.enriched).toBe(true);
  });

  it('drops attraction names the tour did not claim', async () => {
    callMimo.mockResolvedValue(
      JSON.stringify({
        description: 'A river.',
        attractionRelevance: {
          'Cape Coast Castle': 0.2,
          'Kakum National Park': 0.9,
          'Elmina Castle': 0.95,
        },
        primaryAttraction: 'Elmina Castle',
      }),
    );

    const result = await analyzeImage('https://img.example/2.jpg', tourContext);

    expect(result.attractionRelevance).toEqual({
      'Cape Coast Castle': 0.2,
      'Kakum National Park': 0.9,
    });
    expect(result.primaryAttraction).toBeNull();
  });

  it('keeps the CLIP result when MiMo enrichment fails', async () => {
    callMimo.mockRejectedValue(new Error('MiMo timeout'));

    const result = await analyzeImage('https://img.example/3.jpg', tourContext);

    expect(result.labels).toEqual(['water_activities', 'kayak', 'river']);
    expect(result.qualityScore).toBe(0.9);
    expect(result.description).toBeNull();
    expect(result.attractionRelevance).toEqual({});
    expect(result.primaryAttraction).toBeNull();
    expect(result.enriched).toBe(false);
  });

  it('does not call MiMo when CLIP succeeds and enrichment is disabled', async () => {
    process.env.MIMO_IMAGE_ENRICH = '0';

    const result = await analyzeImage('https://img.example/4.jpg', tourContext);

    expect(callMimo).not.toHaveBeenCalled();
    expect(result.labels).toEqual(['water_activities', 'kayak', 'river']);
    expect(result.description).toBeNull();
    expect(result.enriched).toBe(false);
  });

  it('uses the metadata-only fallback only when CLIP is unavailable', async () => {
    clip.classifyImage.mockRejectedValue(new Error('CLIP service down'));
    callMimo.mockResolvedValue(
      JSON.stringify({
        labels: ['adventure', 'outdoor'],
        qualityScore: 0.5,
        subjects: ['nature'],
        description: 'Likely shows outdoor adventure activities',
        categoryHint: 'sports_adventure',
        isRelevantToTour: true,
        attractionRelevance: {},
        primaryAttraction: null,
      }),
    );

    const result = await analyzeImage('https://img.example/5.jpg', tourContext);

    expect(callMimo).toHaveBeenCalledTimes(1);
    const arg = callMimo.mock.calls[0][0];
    expect(arg.user).not.toContain('CLIP vision signals');
    expect(result.description).toBe('Likely shows outdoor adventure activities');
    expect(result.labels).toEqual(['adventure', 'outdoor']);
    expect(result.enriched).toBe(true);
  });

  it('fails when both CLIP and the metadata fallback fail', async () => {
    clip.classifyImage.mockRejectedValue(new Error('CLIP service down'));
    callMimo.mockRejectedValue(new Error('MiMo down'));

    await expect(analyzeImage('https://img.example/6.jpg', tourContext)).rejects.toThrow(
      'MiMo down',
    );
  });
});
