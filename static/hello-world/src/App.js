import React, { useEffect, useState } from 'react';
import { invoke, view } from '@forge/bridge';
import './App.css';

function App() {
  const [contextText, setContextText] = useState('');
  const [specExpanded, setSpecExpanded] = useState(true);
  const [loading, setLoading] = useState(false);
  const [auditData, setAuditData] = useState(null);
  const [createdTickets, setCreatedTickets] = useState({});
  const [creatingTicket, setCreatingTicket] = useState({});
  const [error, setError] = useState(null);

  // Pull the user's highlighted Confluence text when the context menu dialog opens.
  useEffect(() => {
    view.getContext()
      .then((ctx) => {
        const selected =
          ctx?.extension?.selection?.text ||
          ctx?.extension?.selectedText ||
          (typeof ctx?.extension?.selection === 'string' ? ctx.extension.selection : '') ||
          '';

        if (selected) {
          setContextText(selected);
        }
      })
      .catch((err) => {
        console.error('Error fetching context:', err);
      });
  }, []);

  const runAudit = async () => {
    if (!contextText || !contextText.trim()) {
      setError('Please provide or highlight requirement text first.');
      setSpecExpanded(true);
      return;
    }

    setLoading(true);
    setError(null);
    setAuditData(null);
    setCreatedTickets({});
    setCreatingTicket({});

    try {
      const result = await invoke('auditRequirement', { text: contextText });
      setAuditData(result);
      // Collapse the spec editor once results arrive so findings are immediately visible.
      setSpecExpanded(false);
    } catch (err) {
      console.error(err);
      setError(err.message || 'Audit request failed');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateTicket = async (index, ticket) => {
    setCreatingTicket((prev) => ({ ...prev, [index]: true }));
    try {
      const res = await invoke('createJiraIssue', {
        projectKey: 'SCRUM',
        summary: ticket.summary,
        description: ticket.description,
        issueType: ticket.issueType || 'Story'
      });
      setCreatedTickets((prev) => ({ ...prev, [index]: res.key }));
    } catch (err) {
      alert('Error creating ticket: ' + (err.message || err));
    } finally {
      setCreatingTicket((prev) => ({ ...prev, [index]: false }));
    }
  };

  return (
    <div className="fc-root">
      <div className="fc-header">
        <div className="fc-title-group">
          <h2 className="fc-title">ForgeClarify</h2>
          <span className="fc-subtitle">AI Systems Architecture &amp; Spec Auditor</span>
        </div>

        {auditData && (
          <div className="fc-header-badges">
            {auditData.modelUsed && (
              <span className="fc-model-pill">{auditData.modelUsed}</span>
            )}
            {auditData.readinessScore !== undefined && (
              <span
                className={`fc-score-pill ${
                  auditData.readinessScore >= 70 ? 'fc-score-good' : 'fc-score-warn'
                }`}
              >
                Score: {auditData.readinessScore}/100
              </span>
            )}
          </div>
        )}
      </div>

      {/* Compact, collapsible Requirement Spec editor so results stay front-and-center */}
      <div className="fc-spec-box">
        <div className="fc-spec-toolbar">
          <span className="fc-spec-label">Requirement Spec</span>
          <div className="fc-spec-actions">
            {auditData && (
              <button
                type="button"
                className="fc-btn-subtle"
                onClick={() => setSpecExpanded((prev) => !prev)}
              >
                {specExpanded ? 'Hide Spec' : 'Edit Spec'}
              </button>
            )}
            <button
              type="button"
              className="fc-btn-primary"
              disabled={loading}
              onClick={runAudit}
            >
              {loading
                ? 'Auditing with Gemini Helium...'
                : auditData
                  ? 'Re-run Audit'
                  : 'Run Audit'}
            </button>
          </div>
        </div>

        {specExpanded ? (
          <textarea
            rows={3}
            className="fc-textarea"
            placeholder="Paste or edit requirement spec..."
            value={contextText}
            onChange={(e) => setContextText(e.target.value)}
          />
        ) : (
          <p className="fc-spec-preview" title={contextText}>
            {contextText}
          </p>
        )}
      </div>

      {error && (
        <div className="fc-error">
          <strong>Error: </strong>
          {error}
        </div>
      )}

      {auditData && (
        <div>
          <div className="fc-summary">
            <strong>Summary: </strong>
            {auditData.summary}
          </div>

          <div className="fc-findings-grid">
            <div className="fc-card fc-card-ambiguities">
              <strong className="fc-card-title" style={{ color: '#172B4D' }}>
                Ambiguities &amp; Gaps
              </strong>
              <ul className="fc-list">
                {auditData.ambiguities &&
                  auditData.ambiguities.map((item, idx) => <li key={idx}>{item}</li>)}
              </ul>
            </div>

            <div className="fc-card fc-card-risks">
              <strong className="fc-card-title" style={{ color: '#BF2600' }}>
                Architecture Risks
              </strong>
              <ul className="fc-list">
                {auditData.architectureRisks &&
                  auditData.architectureRisks.map((item, idx) => <li key={idx}>{item}</li>)}
              </ul>
            </div>
          </div>

          <h3 className="fc-section-heading">Generated Jira Tickets</h3>
          <div className="fc-tickets">
            {auditData.suggestedTickets &&
              auditData.suggestedTickets.map((ticket, idx) => {
                const typeLabel = ticket.issueType || 'Story';
                const isTask = typeLabel.toLowerCase() === 'task';

                return (
                  <div key={idx} className="fc-ticket-card">
                    <div className="fc-ticket-header">
                      <span className={`fc-type-badge ${isTask ? 'fc-type-task' : ''}`}>
                        {typeLabel}
                      </span>
                      <span className="fc-ticket-summary">{ticket.summary}</span>
                    </div>

                    <p className="fc-ticket-description">{ticket.description}</p>

                    <div className="fc-ticket-footer">
                      {createdTickets[idx] ? (
                        <span className="fc-created-pill">
                          Created: {createdTickets[idx]}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="fc-btn-create"
                          disabled={Boolean(creatingTicket[idx])}
                          onClick={() => handleCreateTicket(idx, ticket)}
                        >
                          {creatingTicket[idx] ? 'Exporting...' : 'Create in Jira'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
