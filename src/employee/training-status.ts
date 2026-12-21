import { Course, IN_PROGRESS_STATUSES } from './constants';
import type { Training } from './schemas/training.schema';

// Storyline sends a completion event and the assessment outcome separately.
const completionEvents = ['finished', 'completed'];
const outcomes = [
  { status: 'pass', labels: ['success', 'pass'] },
  { status: 'action', labels: ['action recommended', 'action needed', 'action'] },
  {
    status: 'assessment',
    labels: ['assessment/coaching recommended', 'assessment recommended', 'assessment'],
  },
];

export function trainingStatus({
  course, status, courseData,
}: Pick<Training, 'course' | 'status' | 'courseData'>): string {
  if (course !== Course.SelfAssessment || !completionEvents.includes(status)) {
    return status;
  }
  const result = courseData?.result ?? courseData?.issues?.result;
  if (typeof result !== 'string') return status;
  const label = result.trim().toLowerCase();
  return outcomes.find(({ labels }) => labels.includes(label))?.status ?? status;
}

export function latestTraining(course: string) {
  return {
    $arrayElemAt: [
      {
        $filter: {
          input: '$trainings',
          as: 'training',
          cond: { $eq: ['$$training.course', { $literal: course }] },
        },
      },
      -1,
    ],
  };
}

// Match the displayed attempt before counting or paginating, including older
// records that still store the generic completion event.
export function assessmentStatusFilter(status: string) {
  const result = {
    $ifNull: ['$$attempt.courseData.result', '$$attempt.courseData.issues.result', ''],
  };
  const label = { $toLower: { $trim: { input: result } } };
  const resolved = {
    $cond: [
      { $in: ['$$attempt.status', completionEvents] },
      {
        $switch: {
          branches: outcomes.map(({ labels, status }) => ({
            case: { $in: [label, labels] },
            then: status,
          })),
          default: '$$attempt.status',
        },
      },
      '$$attempt.status',
    ],
  };
  return {
    $let: {
      vars: { attempt: latestTraining(Course.SelfAssessment) },
      in: {
        $in: [resolved, { $literal: status === 'pending' ? IN_PROGRESS_STATUSES : [status] }],
      },
    },
  };
}
