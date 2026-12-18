import React, { useState, useMemo } from 'react';
import { doc, setDoc } from "firebase/firestore";
import { db } from "../firebase";
import type { ChecklistTemplate, ChecklistRun } from '../types';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { useAppContext, useDataContext, useModalContext } from '../contexts';
import { ChecklistRunModal } from './ChecklistRunModal';
import { ChecklistDetailModal } from './ChecklistDetailModal';
import { ChecklistLibraryModal } from './ChecklistLibraryModal';
import { INSPECTIONS_V2_ENABLED } from '../lib/inspections/flag';

const StatCard: React.FC<{ title: string; value: string | number; change?: string }> = ({ title, value, change }) => (
    <div className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-white/10 rounded-2xl shadow-lg p-4">
        <p className="text-sm text-text-secondary dark:text-dark-text-secondary">{title}</p>
        <p className="text-3xl font-bold text-text-primary dark:text-dark-text-primary mt-1">{value}</p>
        {change && <p className="text-xs text-green-500 mt-1">{change}</p>}
    </div>
);

export const Housekeeping: React.FC = () => {
    const { activeOrg, activeUser, language, usersList } = useAppContext();
    const { checklistRunList, setChecklistRunList, projects, checklistTemplates, handleCreateChecklistTemplate } = useDataContext();
    const { setIsInspectionCreationModalOpen } = useModalContext();

    const [isRunModalOpen, setRunModalOpen] = useState(false);
    const [isDetailModalOpen, setDetailModalOpen] = useState(false);
    const [isLibraryOpen, setIsLibraryOpen] = useState(false);
    const [selectedTemplate, setSelectedTemplate] = useState<ChecklistTemplate | null>(null);

    const housekeepingTemplates = useMemo(() => checklistTemplates.filter(t => t.category === 'Housekeeping'), [checklistTemplates]);
    const housekeepingRuns = useMemo(() => {
        const templateIds = housekeepingTemplates.map(t => t.id);
        return checklistRunList.filter(run => templateIds.includes(run.template_id));
    }, [checklistRunList, housekeepingTemplates]);
    
    const getTranslated = (textRecord: any) => {
      if (typeof textRecord === 'string') return textRecord;
      return textRecord[language] || textRecord[activeOrg.primaryLanguage] || textRecord['en'] || '';
    };

    const handleRunChecklist = (template: ChecklistTemplate) => {
        setSelectedTemplate(template);
        setRunModalOpen(true);
    };

    const handleViewChecklist = (template: ChecklistTemplate) => {
        setSelectedTemplate(template);
        setDetailModalOpen(true);
    }
    
    const handleSubmitRun = async (data: Omit<ChecklistRun, 'id' | 'org_id' | 'executed_by_id' | 'executed_at'>) => {
        if (!activeUser) return;
        const newRun: ChecklistRun = {
            ...data,
            id: `cr_${Date.now()}`,
            org_id: activeOrg.id,
            executed_by_id: activeUser.id,
            executed_at: new Date().toISOString(),
        };
        setChecklistRunList(prev => [newRun, ...prev]);
        setRunModalOpen(false);
        setSelectedTemplate(null);
        try {
            await setDoc(doc(db, 'checklist_runs', newRun.id), newRun);
        } catch (e) {
            console.error(e);
            setChecklistRunList(prev => prev.filter(r => r.id !== newRun.id));
        }
    };

    if (!activeUser) return null;

    return (
        <div className="space-y-6">
            <div className="flex justify-between items-center">
                <div>
                    <h1 className="text-3xl font-bold text-text-primary dark:text-dark-text-primary">Site Housekeeping & Welfare</h1>
                    <p className="text-text-secondary dark:text-dark-text-secondary">Manage cleanliness, waste, and welfare facilities.</p>
                </div>
                <div className="flex gap-2">
                    <Button variant="secondary" onClick={() => setIsLibraryOpen(true)}>
                        Import Checklist
                    </Button>
                    {INSPECTIONS_V2_ENABLED ? (
                        <span className="text-sm text-gray-500">New checks: Inspections, then New, then Quick check.</span>
                    ) : (
                        <Button onClick={() => setIsInspectionCreationModalOpen(true)}>
                            <PlusIcon className="w-5 h-5 mr-2" />
                            New Inspection
                        </Button>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <StatCard title="Overall Score" value="92%" change="+1.5% this week" />
                <StatCard title="Daily Compliance" value="98%" />
                <StatCard title="Open Findings" value="3" />
                <StatCard title="Inspections Today" value="8" />
            </div>

            <Card title="Housekeeping Checklists">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {housekeepingTemplates.map(template => (
                        <div key={template.id} className="p-4 bg-gray-50 dark:bg-slate-800/50 rounded-lg border dark:border-slate-700 flex justify-between items-center">
                            <div>
                                <h4 className="font-semibold text-text-primary dark:text-white">{getTranslated(template.title)}</h4>
                                <p className="text-sm text-text-secondary dark:text-gray-400">{template.items.length} items</p>
                            </div>
                            <div className="space-x-2">
                                <Button size="sm" variant="secondary" onClick={() => handleViewChecklist(template)}>View</Button>
                                <Button size="sm" onClick={() => handleRunChecklist(template)}>Run</Button>
                            </div>
                        </div>
                    ))}
                    {housekeepingTemplates.length === 0 && (
                        <div className="col-span-2 text-center py-8 text-gray-500 border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-xl">
                            <p>No housekeeping checklists found.</p>
                            <Button variant="ghost" className="mt-2" onClick={() => setIsLibraryOpen(true)}>Browse Library</Button>
                        </div>
                    )}
                </div>
            </Card>

            <Card title="Recent Activity">
                <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200 dark:divide-slate-700">
                        <thead className="bg-gray-50 dark:bg-slate-800">
                            <tr>
                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Checklist</th>
                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Executor</th>
                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Score</th>
                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Date</th>
                                <th className="px-4 py-2 text-right text-xs font-medium text-gray-500 uppercase">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="bg-white dark:bg-slate-900 divide-y divide-gray-200 dark:divide-slate-700">
                            {housekeepingRuns.slice(0, 5).map(run => {
                                const template = housekeepingTemplates.find(t => t.id === run.template_id);
                                const user = usersList.find(u => u.id === run.executed_by_id);
                                return (
                                <tr key={run.id}>
                                    <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{template ? getTranslated(template.title) : 'Unknown'}</td>
                                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-300">{user?.name || 'Unknown'}</td>
                                    <td className="px-4 py-3"><Badge color={run.score && run.score >= 85 ? 'green' : 'yellow'}>{run.score}%</Badge></td>
                                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-300">{new Date(run.executed_at).toLocaleDateString()}</td>
                                    <td className="px-4 py-3 text-right"><Button size="sm" variant="ghost">View</Button></td>
                                </tr>
                                )
                            })}
                            {housekeepingRuns.length === 0 && (
                                <tr>
                                    <td colSpan={5} className="text-center py-8 text-sm text-gray-500">No housekeeping inspections have been recorded yet.</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </Card>

            {isRunModalOpen && selectedTemplate && projects[0] && (
                <ChecklistRunModal
                    template={selectedTemplate}
                    project={projects.find(p => p.org_id === activeOrg.id) || projects[0]}
                    user={activeUser}
                    onClose={() => setRunModalOpen(false)}
                    onSubmit={handleSubmitRun}
                />
            )}
            
            {isDetailModalOpen && selectedTemplate && projects[0] && (
                 <ChecklistDetailModal
                    template={selectedTemplate}
                    organization={activeOrg}
                    project={projects.find(p => p.org_id === activeOrg.id) || projects[0]}
                    user={activeUser}
                    onClose={() => setDetailModalOpen(false)}
                />
            )}

            {/* Library Modal */}
            <ChecklistLibraryModal 
                isOpen={isLibraryOpen} 
                onClose={() => setIsLibraryOpen(false)} 
                onImport={handleCreateChecklistTemplate}
            />

        </div>
    );
};

const PlusIcon = (props: React.SVGProps<SVGSVGElement>) => (
    <svg {...props} xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
    </svg>
);